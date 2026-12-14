import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import { build } from 'vite';
import * as T from 'three/webgpu';
import { float, ivec2, positionWorld, texture, textureLoad, uniform, vec2, vec3, vec4 } from 'three/tsl';
import {
  IMPOSTOR_CAP_BYTES, IMPOSTOR_GRID, IMPOSTOR_GUARD, IMPOSTOR_POLE_Y, IMPOSTOR_SIZE, IMPOSTOR_TILE, compressedArrayBytes,
  createCrownImpostors, createFallbackImpostorMaps, crownCoverage, crownDepthWeights, decodeHeight, fallbackImpostorBytes, foldCell, foldOct01, frameBasis,
  frameDirection, frameUV, impostorActive, impostorBytes, impostorFade, octDecodeY, octEncodeY, productionImpostorMaps, tileUV, viewBlend,
} from '../src/render/webgpu/impostors';
import {
  CAUSTIC_MAX, CAUSTIC_MIN, CAUSTIC_SIZE, CAUSTIC_TILE_BYTES, FLOW_CHART_BITS_BYTES, FLOW_CHART_BYTES, FLOW_CHART_CELL_M,
  FLOW_CHART_SIZE, causticApply, flowChartOrigin,
  FLOW_SPEED_CAP, FlowChart, LAP_MAX_M, REFRACT_UV_CAP, SPECULAR_CAP, TANNIN_INSCATTER, WATER_F0,
  advectionWeights, buildCausticTile, capSpecular, causticFade, causticNode, causticRaw, clampRefractOffset,
  createCausticTexture, createOpaqueSnapshot, createStreamMaterial, createStreamSSR, decodeCaustic, fresnelWater,
  lapWidth, opticalPath, packSSR, ssrConfidence, streakEnvelope, streamOpticsBytes, streamRoughness,
  transmittedLight, unpackSSR, waterTransmittance, type StreamObstacles, type StreamSpline,
} from '../src/render/webgpu/stream-optics';
import type { LightBridge } from '../src/render/webgpu/env-passes';

const close = (a: number, b: number, eps: number, msg: string) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);
const dirs = (): number[][] => {
  const out: number[][] = [];
  for (let i = 0; i <= 24; i++) for (let j = 0; j < 48; j++) {
    const th = (i / 24) * Math.PI, ph = (j / 48) * Math.PI * 2;
    out.push([Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)]);
  }
  return out;
};

// ---------------------------------------------------------------------------
// Octahedral crown impostors
// ---------------------------------------------------------------------------

test('octahedral Y-pole encode/decode round-trips both hemispheres', () => {
  const e = [0, 0], d = [0, 0, 0];
  let upper = 0, lower = 0;
  for (const [x, y, z] of dirs()) {
    octEncodeY(x, y, z, e);
    assert.ok(e[0] >= 0 && e[0] <= 1 && e[1] >= 0 && e[1] <= 1, 'encoded into [0,1]²');
    octDecodeY(e[0], e[1], d);
    close(d[0], x, 1e-9, 'x'); close(d[1], y, 1e-9, 'y'); close(d[2], z, 1e-9, 'z');
    if (y > 0) upper++; else if (y < 0) lower++;
  }
  assert.ok(upper > 400 && lower > 400, 'sampled both hemispheres');
});

test('octahedral poles and seams are exact and continuous', () => {
  const e = [0, 0], d = [0, 0, 0], a = [0, 0, 0], b = [0, 0, 0], f = [0, 0];
  assert.deepEqual(octEncodeY(0, 1, 0, e), [0.5, 0.5]);
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    octDecodeY(u, v, d);
    close(d[1], -1, 1e-12, `corner ${u},${v} is the lower pole`);
  }
  octEncodeY(0, -1, 0, e);
  assert.ok([0, 1].includes(e[0]) && [0, 1].includes(e[1]), 'lower pole encodes to a corner');
  // Equator continuity: tiny ±y around the horizon land on neighbouring texels.
  const p = [0, 0], q = [0, 0];
  for (const ph of [0.1, 1.3, 2.9, 4.4, 5.8]) {
    octEncodeY(Math.cos(ph), 1e-7, Math.sin(ph), p);
    octEncodeY(Math.cos(ph), -1e-7, Math.sin(ph), q);
    close(p[0], q[0], 1e-6, 'equator u'); close(p[1], q[1], 1e-6, 'equator v');
  }
  // Outer border: (0, v) and (0, 1 − v) are the same lower-hemisphere direction, and folding is continuous.
  for (const v of [0.1, 0.27, 0.5, 0.73]) {
    octDecodeY(0, v, a); octDecodeY(0, 1 - v, b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-12, `left seam ${v}`);
    octDecodeY(1, v, a); octDecodeY(1, 1 - v, b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-12, `right seam ${v}`);
    foldOct01(-0.01, v, f); octDecodeY(f[0], f[1], a); octDecodeY(0.01, 1 - v, b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-12, `fold ${v}`);
  }
});

// Read-only twin of Sol's bake (`scripts/assets/kibale-impostors.ts` octDirection, `kibale-botany.ts` basis).
function solOctDirection(u: number, v: number): number[] {
  const x = 2 * u - 1, z = 2 * v - 1, y = 1 - Math.abs(x) - Math.abs(z);
  const p = y >= 0 ? [x, y, z] : [(1 - Math.abs(z)) * Math.sign(x || 1), y, (1 - Math.abs(x)) * Math.sign(z || 1)];
  const l = Math.hypot(p[0], p[1], p[2]);
  return [p[0] / l, p[1] / l, p[2] / l];
}
function solBasis(d: number[]): number[] {
  const up0 = Math.abs(d[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0];
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
  const right = unit(cross(up0, d));
  return [...right, ...unit(cross(d, right))];
}
const blendDirection = (u: number, v: number, out: number[]) => {
  const o = new Array(9).fill(0), d = [0, 0, 0];
  viewBlend(u, v, o);
  out[0] = out[1] = out[2] = 0;
  for (let k = 0; k < 3; k++) {
    frameDirection(o[2 * k], o[2 * k + 1], d);
    for (let c = 0; c < 3; c++) out[c] += o[6 + k] * d[c];
  }
  const l = Math.hypot(out[0], out[1], out[2]);
  for (let c = 0; c < 3; c++) out[c] /= l;
  return out;
};

test('all 64 view centres match the Sol bake: direction, basis and unit weight', () => {
  const o = new Array(9).fill(0), d = [0, 0, 0], b = [0, 0, 0, 0, 0, 0];
  let upper = 0, lower = 0, equator = 0, poles = 0;
  for (let iy = 0; iy < IMPOSTOR_GRID; iy++) for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
    const u = (ix + 0.5) / 8, v = (iy + 0.5) / 8, sol = solOctDirection(u, v);
    frameDirection(ix, iy, d);
    const err = Math.acos(Math.min(1, d[0] * sol[0] + d[1] * sol[1] + d[2] * sol[2]));
    assert.ok(err <= 1e-6, `centre ${ix},${iy} direction error ${err}`);
    frameBasis(d[0], d[1], d[2], b);
    const sb = solBasis(sol);
    for (let c = 0; c < 6; c++) close(b[c], sb[c], 1e-9, `centre ${ix},${iy} basis ${c}`);
    viewBlend(u, v, o);
    assert.equal(o[0], ix, `centre ${ix},${iy} column`); assert.equal(o[1], iy, `centre ${ix},${iy} row`);
    close(o[6], 1, 1e-12, `centre ${ix},${iy} has full weight`);
    const projected = [o[6], o[7], o[8]] as const;
    assert.deepEqual(crownDepthWeights([-0.8, 1, 0.7], projected), [1, 0, 0]);
    assert.deepEqual(crownCoverage(projected, [1, 1, 1]), { coverage: 1, keep: true });
    if (sol[1] > 1e-12) upper++; else if (sol[1] < -1e-12) lower++; else equator++;
    if (Math.abs(sol[1]) > IMPOSTOR_POLE_Y) poles++;
    // An on-axis ray through the centre lands mid-image, −up is image +y.
    const out = [0, 0, 0, 0];
    frameUV(d[0] * 5 + b[3] * 0.2, d[1] * 5 + b[4] * 0.2, d[2] * 5 + b[5] * 0.2, -d[0], -d[1], -d[2], ix, iy, 0, out);
    close(out[0], 0.5, 1e-9, 'image u'); close(out[1], 0.4, 1e-9, 'image v runs along −up');
    assert.equal(out[2], 1, 'valid'); assert.equal(out[3], 1, 'inside');
    frameUV(-d[0] * 5, -d[1] * 5, -d[2] * 5, d[0], d[1], d[2], ix, iy, 0, out);
    assert.equal(out[2], 0, 'ray leaving the view face is an invalid back projection');
  }
  assert.deepEqual([upper, equator, lower], [24, 16, 24], 'both hemispheres and the equator ring');
  assert.ok(poles > 0, 'some centres take the pole basis');
});

test('view blend folds over octahedral edges and corners with unit weights', () => {
  const o = new Array(9).fill(0), f = [0, 0];
  for (let i = 0; i <= 64; i++) for (let j = 0; j <= 64; j++) {
    const u = i / 64, v = j / 64;
    viewBlend(u, v, o);
    close(o[6] + o[7] + o[8], 1, 1e-12, 'Σw');
    for (let k = 0; k < 3; k++) {
      assert.ok(o[6 + k] >= -1e-12, 'non-negative weight');
      assert.ok(Number.isInteger(o[2 * k]) && o[2 * k] >= 0 && o[2 * k] < 8 && o[2 * k + 1] >= 0 && o[2 * k + 1] < 8, 'folded into grid');
    }
  }
  assert.deepEqual(foldCell(-1, 2, f), [0, 5], 'left edge reflects and reverses the row');
  assert.deepEqual(foldCell(8, 6, f), [7, 1], 'right edge');
  assert.deepEqual(foldCell(3, -1, f), [4, 0], 'top edge reflects and reverses the column');
  assert.deepEqual(foldCell(-1, -1, f), [7, 7], 'corner folds both axes');
  assert.deepEqual(foldCell(8, 8, f), [0, 0], 'opposite corner');
  // Paired seam approaches: (0, v) and (0, 1 − v) are one direction, and so is the blend.
  const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0];
  for (const v of [0.03, 0.2, 0.41, 0.5, 0.66, 0.97]) for (const [x0, x1] of [[0, 0], [1, 1]]) {
    blendDirection(x0, v, a); blendDirection(x1, 1 - v, b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-9, `seam u=${x0} v=${v}`);
    blendDirection(Math.abs(x0 - 1e-7), v, c);
    for (let k = 0; k < 3; k++) close(a[k], c[k], 1e-5, `seam approach u=${x0} v=${v}`);
    blendDirection(v, x0, a); blendDirection(1 - v, x1, b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-9, `seam v=${x0} u=${v}`);
  }
  // Both hemispheres blend continuously across the equator diamond.
  const e = [0, 0];
  for (const ph of [0.2, 1.9, 3.3, 5.1]) {
    octEncodeY(Math.cos(ph), 1e-7, Math.sin(ph), e); blendDirection(e[0], e[1], a);
    octEncodeY(Math.cos(ph), -1e-7, Math.sin(ph), e); blendDirection(e[0], e[1], b);
    for (let k = 0; k < 3; k++) close(a[k], b[k], 1e-5, `equator ${ph}`);
  }
});

test('depth coherence preserves equal-depth unit weights and rejects inactive foregrounds', () => {
  const validity = [0.5, 0.25, 0.25] as const;
  assert.deepEqual(crownDepthWeights([-0.7, -0.7, -0.7], validity), validity);
  assert.deepEqual(crownDepthWeights([-1, 0.2, 1], [0, 0, 0]), [0, 0, 0]);
  const weights = crownDepthWeights([0.5, 1, -0.5], [0.5, 0, 0.5]);
  assert.equal(weights[0], 0.5, 'inactive closer view cannot reduce the front weight');
  assert.equal(weights[1], 0);
  close(weights[2], 0.5 * (0.12 + 0.88 * Math.exp(-2.2)), 1e-12, 'rear weight');
  assert.ok(weights[2] > 0.5 * 0.12 && weights[2] < 0.5);
  const blendedHeight = (weights[0] * 0.5 - weights[2] * 0.5) / (weights[0] + weights[2]);
  assert.ok(blendedHeight > 0.3 && blendedHeight < 0.5, 'the normalized hit moves toward the front layer');
});

test('transparent crown texels cannot change a hit or the cutout as dilated depth varies', () => {
  const projected = [0.6, 0.4, 0] as const;
  const alpha = [1, 0, 0] as const;
  const validity = [projected[0] * alpha[0], projected[1] * alpha[1], projected[2] * alpha[2]] as const;
  const blank = [0, 0, 0] as const;
  for (const emptyHeight of [-1, -0.5, 0.5, 1, 999, NaN, Infinity, -Infinity]) {
    const heights = [-0.5, emptyHeight, NaN] as const;
    assert.deepEqual(crownDepthWeights(heights, validity), [0.6, 0, 0]);
    assert.deepEqual(crownCoverage(projected, alpha, heights), { coverage: 0.6, keep: true });
    assert.deepEqual(crownDepthWeights(heights, blank), blank);
    assert.deepEqual(crownCoverage(projected, blank, heights), { coverage: 0, keep: false });
  }
  assert.deepEqual(crownCoverage(projected, [0.5, 0, 0]), { coverage: 0.3, keep: false });
  assert.deepEqual(crownCoverage(projected, [1, 1, 1]), { coverage: 1, keep: true });
  assert.deepEqual(crownCoverage(blank, [1, 1, 1]), { coverage: 0, keep: false });
  assert.deepEqual(crownCoverage([1e-3, 0, 0], alpha), { coverage: 1, keep: false });
});

test('malformed positive-weight crown hits never contribute to attributes or change silhouette coverage', () => {
  const projected = [0.6, 0.4, 0] as const;
  const opaque = [1, 1, 1] as const;
  const invalidHeights = [NaN, Infinity, -Infinity, -1.01, 1.01];
  for (const invalid of invalidHeights) {
    const heights = [-0.5, invalid, 0] as const;
    const weights = crownDepthWeights(heights, projected);
    assert.ok(weights.every(Number.isFinite));
    assert.deepEqual(weights, [0.6, 0, 0]);
    assert.deepEqual(crownCoverage(projected, opaque, heights), { coverage: 1, keep: true });
  }
  for (const heights of [[NaN, Infinity, -Infinity], [-1.01, 1.01, 0]] as const) {
    const weights = crownDepthWeights(heights, projected);
    assert.ok(weights.every(Number.isFinite));
    assert.deepEqual(weights, [0, 0, 0]);
    assert.deepEqual(crownCoverage(projected, opaque, heights), { coverage: 1, keep: false });
  }
  assert.deepEqual(crownDepthWeights([-1, NaN, 1], [0.6, 0, 0.4]),
    [0.6 * (0.12 + 0.88 * Math.exp(-4.4)), 0, 0.4], 'both decoded endpoints are usable');
  assert.deepEqual(crownCoverage([0.6, 0.399, 0.001], opaque, [NaN, 1.01, -1]), { coverage: 1, keep: false });
});

test('tile mapping keeps the inner image and every sampled mip inside its guard', () => {
  for (const tier of ['high', 'smooth'] as const) {
    const tile = IMPOSTOR_TILE[tier], guard = IMPOSTOR_GUARD[tier];
    assert.equal(IMPOSTOR_SIZE[tier], tile * 8);
    close(tileUV(0.5, tile, guard, 0), 0.5, 1e-12, `${tier} centre`);
    close(tileUV(0, tile, guard, 0), guard / tile, 1e-12, `${tier} image edge sits on the guard`);
    close(tileUV(1, tile, guard, 0), 1 - guard / tile, 1e-12, `${tier} far image edge`);
    for (let lod = 0; lod <= 3; lod += 0.25) {
      const level = Math.ceil(lod), texels = tile >> level, half = 0.5 / texels;
      for (const img of [-0.2, 0, 1, 1.3]) {
        const t = tileUV(img, tile, guard, lod);
        assert.ok(t >= half - 1e-12 && t <= 1 - half + 1e-12, `${tier} lod ${lod} stays half a mip-${level} texel inside`);
      }
    }
  }
  assert.equal(decodeHeight(0.5), 0); assert.equal(decodeHeight(0), 1); assert.equal(decodeHeight(1), -1);
});

test('impostor ledger, band and fallback maps', () => {
  assert.equal(compressedArrayBytes(384, 1, 1), 147_456);
  assert.equal(impostorBytes('high'), 4_700_160);
  assert.equal(impostorBytes('smooth'), 1_175_040);
  assert.ok(impostorBytes('high') <= IMPOSTOR_CAP_BYTES.high && IMPOSTOR_CAP_BYTES.high === 4_718_592);
  assert.ok(impostorBytes('smooth') <= IMPOSTOR_CAP_BYTES.smooth && IMPOSTOR_CAP_BYTES.smooth === 1_572_864);
  assert.equal(fallbackImpostorBytes(), 1_572_864);
  assert.ok(fallbackImpostorBytes() <= IMPOSTOR_CAP_BYTES.smooth);
  assert.equal(impostorActive(100, false), true);
  assert.equal(impostorActive(40, false), false);
  assert.equal(impostorActive(58, true), true, 'hysteresis keeps an active crown just inside 60 m');
  assert.equal(impostorActive(62, false), false, 'hysteresis delays entry until 66 m');
  assert.equal(impostorFade(100), 1);
  assert.equal(impostorFade(30), 0);
  assert.equal(impostorFade(200), 0);
  const a = createFallbackImpostorMaps(64), b = createFallbackImpostorMaps(64);
  const pixels = (t: T.Texture) => (t.image as { data: Uint8Array }).data;
  const da = pixels(a.albedoCoverage), db = pixels(b.albedoCoverage);
  assert.deepEqual(Buffer.from(da), Buffer.from(db), 'deterministic bake');
  let covered = 0;
  for (let k = 3; k < da.length; k += 4) covered += +(da[k] > 0);
  assert.ok(covered > da.length / 4 * 0.2, 'crowns cover their frames');
  for (const t of [a, b]) { t.albedoCoverage.dispose(); t.normalDepth.dispose(); }
});

// ---------------------------------------------------------------------------
// Obstacle flow chart
// ---------------------------------------------------------------------------

function straightStream(speed: number): StreamSpline {
  const n = 41, x = new Float32Array(n), z = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = -50 + i * 2.5;
  return { count: n, x, z, halfWidth: new Float32Array(n).fill(3), speed: new Float32Array(n).fill(speed) };
}
const obstacles: StreamObstacles = {
  stones: new Float32Array([0, 0, 0.4]), stoneCount: 1,
  logs: new Float32Array([6, -1.5, 6.5, -0.5, 0.15]), logCount: 1,
  pools: new Float32Array(0), poolCount: 0,
};
const noObstacles: StreamObstacles = { stones: new Float32Array(0), stoneCount: 0, logs: new Float32Array(0), logCount: 0, pools: new Float32Array(0), poolCount: 0 };
const ORIGIN = -16;
const texel = (chart: FlowChart, x: number, z: number) => {
  const i = Math.floor((x - ORIGIN) / FLOW_CHART_CELL_M), j = Math.floor((z - ORIGIN) / FLOW_CHART_CELL_M);
  const k = (j * FLOW_CHART_SIZE + i) * 4, d = chart.data;
  return { vx: d[k], vz: d[k + 1], sd: d[k + 2], wake: d[k + 3], k };
};

test('flow chart deflects around stones, keeps downstream sign and caps speed', () => {
  const chart = new FlowChart();
  chart.build(straightStream(0.8), obstacles, ORIGIN, ORIGIN);
  const inside = texel(chart, 0.06, 0.06);
  assert.ok(inside.sd < 0 && inside.vx === 0 && inside.vz === 0, 'stone footprint is solid');
  assert.ok(texel(chart, 0, 4).sd < 0, 'beyond the bank is dry');
  const above = texel(chart, -0.44, 0.31), below = texel(chart, -0.44, -0.31);
  assert.ok(above.vz > 0.05 && below.vz < -0.05, `flow parts around the stone (${above.vz}, ${below.vz})`);
  const free = texel(chart, -12, 0.06);
  close(free.vx, 0.8 * (1 - 0.65 * (0.0625 / 3) ** 2), 1e-5, 'analytic flow away from obstacles');
  close(free.vz, 0, 1e-6, 'no cross flow away from obstacles');
  let wet = 0;
  for (let k = 0; k < chart.data.length; k += 4) {
    if (chart.data[k + 2] <= 0) continue;
    wet++;
    assert.ok(chart.data[k] > 0, 'downstream component stays positive');
    assert.ok(Math.hypot(chart.data[k], chart.data[k + 1]) <= FLOW_SPEED_CAP + 1e-6, 'speed cap');
  }
  assert.ok(wet > 11_000, `chart covers the 6 m channel (${wet} texels)`);
  const fast = new FlowChart();
  fast.build(straightStream(3), obstacles, ORIGIN, ORIGIN);
  let peak = 0;
  for (let k = 0; k < fast.data.length; k += 4) peak = Math.max(peak, Math.hypot(fast.data[k], fast.data[k + 1]));
  close(peak, FLOW_SPEED_CAP, 1e-5, 'fast spline clamped to 1.5 m/s');
  chart.dispose(); fast.dispose();
});

test('flow chart wake streaks downstream, pressure upstream, deterministic and allocation-free', () => {
  const chart = new FlowChart(), data = chart.data, half = chart.half;
  chart.build(straightStream(0.8), obstacles, ORIGIN, ORIGIN);
  const near = texel(chart, 1.06, 0.06), far = texel(chart, 3.06, 0.06), up = texel(chart, -0.56, 0.06);
  assert.ok(near.wake > 0.4 && near.wake <= 1, `downstream wake ${near.wake}`);
  assert.ok(far.wake > 0 && far.wake < near.wake, 'wake decays downstream');
  close(near.wake / far.wake, Math.exp(2 / 1.2), 0.35, 'exp(−s/1.2) decay');
  assert.ok(up.wake < 0, `upstream pressure is negative (${up.wake})`);
  assert.equal(texel(chart, -12, 2).wake, 0, 'no wake away from obstacles');
  const snapshot = Float32Array.from(data);
  chart.build(straightStream(0.8), obstacles, ORIGIN, ORIGIN);
  assert.equal(chart.data, data, 'reuses the float mirror');
  assert.equal(chart.half, half, 'reuses the half-float upload');
  assert.deepEqual(chart.data, snapshot, 'deterministic rebuild');
  for (const k of [near.k, far.k, up.k]) for (let c = 0; c < 4; c++) assert.equal(half[k + c], T.DataUtils.toHalfFloat(data[k + c]));
  assert.equal(chart.texture.type, T.HalfFloatType);
  assert.equal(FLOW_CHART_BYTES, 524_288);
  chart.dispose();
});

test('flow chart caps open channel ends, keeps disconnected spans and marks dry beds', () => {
  const chart = new FlowChart();
  // Audit case: one segment x −1..+1, half-width 0.5 m. (15.0625, 0.0625) must be dry, not +0.4375 m wet.
  const short: StreamSpline = { count: 2, x: new Float32Array([-1, 1]), z: new Float32Array(2), halfWidth: new Float32Array([0.5, 0.5]), speed: new Float32Array([1, 1]) };
  chart.build(short, noObstacles, ORIGIN, ORIGIN);
  const far = texel(chart, 15.0625, 0.0625);
  assert.ok(far.sd <= 0 && far.vx === 0 && far.vz === 0, `beyond the open end is dry (${far.sd})`);
  close(texel(chart, 1.3125, 0.0625).sd, 0.5 - Math.hypot(0.3125, 0.0625), 1e-6, 'round cap distance');
  assert.ok(texel(chart, 0.0625, 0.0625).sd > 0.4, 'centre stays wet');
  // Two spans with no channel between samples 1 and 2.
  const spans: StreamSpline = { count: 4, x: new Float32Array([-12, -6, 6, 12]), z: new Float32Array(4), halfWidth: new Float32Array(4).fill(1),
    speed: new Float32Array(4).fill(0.5), connected: new Uint8Array([1, 0, 1]) };
  chart.build(spans, noObstacles, ORIGIN, ORIGIN);
  assert.ok(texel(chart, 0.0625, 0.0625).sd <= 0, 'gap between disconnected spans is dry');
  assert.ok(texel(chart, -9.0625, 0.0625).sd > 0 && texel(chart, 9.0625, 0.0625).sd > 0, 'both spans wet');
  // A depth grid shallower than 1.5 cm forces the bed dry.
  const depth = new Float32Array(FLOW_CHART_SIZE * FLOW_CHART_SIZE).fill(0.3);
  const t = texel(chart, -9.0625, 0.0625);
  depth[t.k / 4] = 0.01;
  chart.build(spans, noObstacles, ORIGIN, ORIGIN, depth);
  assert.ok(chart.data[t.k + 2] <= 0, 'shallow bed is dry');
  depth[t.k / 4] = NaN;
  chart.build(spans, noObstacles, ORIGIN, ORIGIN, depth);
  assert.ok(chart.data[t.k + 2] <= 0 && !chart.isStream(t.k / 4 % FLOW_CHART_SIZE, Math.floor(t.k / 4 / FLOW_CHART_SIZE)),
    'failed terrain depth query (NaN) is a dry cell');
  assert.ok(texel(chart, -9.1875, 0.0625).sd > 0, 'neighbour stays wet');
  chart.dispose();
});

test('stream bitset separates channel water from pools', () => {
  const chart = new FlowChart();
  const pool: StreamObstacles = { ...noObstacles, pools: new Float32Array([0, 0, 8]), poolCount: 1 };
  const poolStone: StreamObstacles = { ...obstacles, pools: pool.pools, poolCount: 1 };
  const none: StreamSpline = { count: 0, x: new Float32Array(0), z: new Float32Array(0), halfWidth: new Float32Array(0), speed: new Float32Array(0) };
  chart.build(none, pool, ORIGIN, ORIGIN);
  let wet = 0, members = 0;
  for (let k = 0; k < chart.data.length; k += 4) wet += +(chart.data[k + 2] > 0);
  for (const w of chart.bits) members += w;
  assert.ok(wet > 10_000, `pool-only chart has open water (${wet})`);
  assert.equal(members, 0, 'pool-only chart has no stream members');
  assert.equal(chart.bits.byteLength, FLOW_CHART_BITS_BYTES);
  assert.equal(FLOW_CHART_BITS_BYTES, 8192);
  chart.build(straightStream(0.8), poolStone, ORIGIN, ORIGIN);
  const i = (x: number) => Math.floor((x - ORIGIN) / FLOW_CHART_CELL_M);
  assert.equal(chart.isStream(i(-12), i(0.06)), true, 'channel texel is stream');
  assert.equal(chart.isStream(i(0.06), i(5.06)), false, 'pool texel off the channel is not stream');
  assert.ok(texel(chart, 0.06, 5.06).sd > 0, 'pool texel is still open water');
  assert.equal(chart.isStream(i(0.06), i(0.06)), false, 'stone footprint is not stream');
  assert.equal(chart.isStream(-1, 3), false, 'outside the chart');
  assert.equal(flowChartOrigin(0), -16);
  assert.equal(flowChartOrigin(5.01), (40 - 128) * 0.125, 'E4 absolute lattice');
  chart.dispose();
});

test('flow chart rebuilds only on change and allocates nothing when warm', () => {
  const chart = new FlowChart(), spline = straightStream(0.8);
  assert.equal(chart.update(spline, obstacles, ORIGIN, ORIGIN, 1), true);
  assert.equal(chart.update(spline, obstacles, ORIGIN, ORIGIN, 1), false, 'same origin and geometry skips');
  assert.equal(chart.update(spline, obstacles, ORIGIN + 0.125, ORIGIN, 1), true, 'new origin rebuilds');
  assert.equal(chart.update(spline, obstacles, ORIGIN + 0.125, ORIGIN, 2), true, 'new geometry version rebuilds');
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc') as () => void;
  for (let n = 0; n < 40; n++) chart.build(spline, obstacles, ORIGIN, ORIGIN);
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let n = 0; n < 6; n++) chart.build(spline, obstacles, ORIGIN, ORIGIN);
  const grown = process.memoryUsage().heapUsed - before;
  assert.ok(grown < 256 * 1024, `warm rebuilds grew the heap by ${grown} B over 6 builds`);
  chart.dispose();
});

// ---------------------------------------------------------------------------
// Optics
// ---------------------------------------------------------------------------

test('Beer–Lambert transmission, Fresnel and specular bounds', () => {
  const t = [0, 0, 0];
  assert.deepEqual(waterTransmittance(0, t), [1, 1, 1]);
  waterTransmittance(1, t);
  close(t[0], Math.exp(-2.35), 1e-12, 'red'); close(t[1], Math.exp(-2.95), 1e-12, 'green'); close(t[2], Math.exp(-4.65), 1e-12, 'blue');
  assert.ok(t[0] > t[1] && t[1] > t[2], 'tannin keeps red longest');
  const capped = [0, 0, 0];
  waterTransmittance(10, capped); waterTransmittance(3, t);
  assert.deepEqual(capped, t, 'optical path capped at 3 m');
  const out = [0, 0, 0];
  transmittedLight([0.2, 0.15, 0.1], [1, 1, 1], 100, out);
  for (let c = 0; c < 3; c++) close(out[c], 0.2 * t[c] * 0 + [0.2, 0.15, 0.1][c] * t[c] + TANNIN_INSCATTER[c] * (1 - t[c]), 1e-12, 'deep limit');
  transmittedLight([0.2, 0.15, 0.1], [1, 1, 1], 0, out);
  assert.deepEqual(out, [0.2, 0.15, 0.1], 'zero path shows the bed');
  close(fresnelWater(1), WATER_F0, 1e-12, 'normal incidence');
  close(fresnelWater(0), 1, 1e-12, 'grazing');
  for (let c = 0; c < 1; c += 0.05) assert.ok(fresnelWater(c) >= fresnelWater(c + 0.05), 'monotonic');
  assert.equal(capSpecular(1e6), SPECULAR_CAP);
  assert.equal(capSpecular(2.5), 2.5);
  close(opticalPath(0, 0, 0, 0, -1, 0.5), Math.hypot(1, 0.5), 1e-12, 'path between reconstructed points');
  assert.equal(opticalPath(0, 0, 0, 0, -9, 0), 3);
  const o = [0, 0];
  clampRefractOffset(0.3, -0.4, 1, o);
  close(Math.hypot(o[0], o[1]), REFRACT_UV_CAP, 1e-12, 'UV offset cap');
  clampRefractOffset(0.3, -0.4, 0, o);
  assert.equal(Math.hypot(o[0], o[1]), 0, 'outside the pool mask');
  close(streamRoughness(0, 0), 0.08, 1e-12, 'still'); close(streamRoughness(9, 0), 0.14, 1e-12, 'fast');
  close(streamRoughness(0.7, 1), 0.04, 1e-12, 'sheltered');
});

test('advection, streak and lap envelopes', () => {
  const w = [0, 0, 0, 0];
  for (let t = 0; t < 3; t += 0.037) { advectionWeights(t, 1, w); close(w[2] + w[3], 1, 1e-12, 'Σw'); }
  advectionWeights(0, 1, w);
  assert.equal(w[2], 0, 'a layer has zero weight when its phase resets');
  assert.equal(streakEnvelope(0), 1);
  close(streakEnvelope(1.2), Math.exp(-1), 1e-12, 'e-fold at 1.2 m');
  assert.equal(streakEnvelope(-0.1), 0);
  for (let n = -1; n <= 2; n += 0.01) assert.ok(lapWidth(n) < LAP_MAX_M && lapWidth(n) > 0, 'lap under 4 cm');
});

test('caustic tile is periodic, unit mean and clamped', () => {
  for (const [u, v] of [[0.13, 0.71], [0.5, 0.02], [0.99, 0.4]]) {
    close(causticRaw(u + 1, v), causticRaw(u, v), 1e-9, 'period u');
    close(causticRaw(u, v - 1), causticRaw(u, v), 1e-9, 'period v');
  }
  const tile = buildCausticTile();
  assert.equal(tile.length, CAUSTIC_TILE_BYTES);
  let sum = 0, lo = Infinity, hi = -Infinity;
  for (const b of tile) { const x = decodeCaustic(b); sum += x; lo = Math.min(lo, x); hi = Math.max(hi, x); }
  close(sum / tile.length, 1, 0.002, 'unit mean');
  assert.ok(lo >= CAUSTIC_MIN - 1e-9 && hi <= CAUSTIC_MAX + 1e-9, `clamp [${lo}, ${hi}]`);
  assert.ok(hi - lo > 0.6, 'real caustic contrast');
  // Wrap seams are no rougher than the interior.
  const n = CAUSTIC_SIZE;
  let interior = 0, seam = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x + 1 < n; x++) interior = Math.max(interior, Math.abs(tile[y * n + x + 1] - tile[y * n + x]));
    seam = Math.max(seam, Math.abs(tile[y * n] - tile[y * n + n - 1]), Math.abs(tile[y] - tile[(n - 1) * n + y]));
  }
  assert.ok(seam <= interior, `seam ${seam} vs interior ${interior}`);
  assert.equal(causticFade(0), 0);
  close(causticFade(0.08), 1, 1e-12, 'full at 8 cm');
  assert.equal(causticFade(0.85), 0);
});

test('caustics: dry support returns exactly 1 and the gate applies once', () => {
  assert.equal(causticApply(1.6, 0.08, 1, 0), 1, 'dry 8 cm bed is untouched');
  assert.equal(causticApply(0.3, 0.3, 1, 0), 1, 'dry at any depth');
  assert.equal(causticApply(1.6, 0, 1, 1), 1, 'zero depth');
  assert.equal(causticApply(1.6, 0.3, 0, 1), 1, 'fully shadowed');
  const lit = causticApply(1.6, 0.3, 1, 1), half = causticApply(1.6, 0.3, 0.5, 1);
  assert.ok(lit > 1 && lit <= CAUSTIC_MAX, `lit caustic ${lit}`);
  close(half - 1, (lit - 1) * 0.5, 1e-12, 'gate scales the blend linearly, once');
});

test('SSR hit words pack two 16-bit UVs and reserve all ones for a miss', () => {
  const b = [0, 0, 0, 0], uv = [0, 0];
  for (const [u, v] of [[0, 0], [1, 1], [0.5, 0.25], [0.123456, 0.987654], [0.99999, 0.00001]]) {
    packSSR(u, v, b);
    assert.ok(b.every(x => Number.isInteger(x) && x >= 0 && x <= 255), 'bytes');
    assert.ok(!(b[0] === 255 && b[1] === 255 && b[2] === 255 && b[3] === 255), 'never the miss sentinel');
    assert.equal(unpackSSR(b, uv), true);
    close(uv[0], u, 1.5 / 65535, 'u'); close(uv[1], v, 1.5 / 65535, 'v');
  }
  assert.equal(unpackSSR([255, 255, 255, 255], uv), false);
  assert.equal(ssrConfidence(0, 0.5, 0, 0.1), 0, 'screen edge');
  assert.equal(ssrConfidence(0.5, 0.5, 0, 0.6), 0, 'rough cut');
  assert.equal(ssrConfidence(0.5, 0.5, 0.16, 0.1), 0, 'thick residual');
  close(ssrConfidence(0.5, 0.5, 0, 0), 1, 1e-12, 'full confidence');
});

test('stream optics ledger', () => {
  const high = streamOpticsBytes('high'), smooth = streamOpticsBytes('smooth');
  assert.deepEqual(high, { snapshot: 4_608_000, ssr: 2_304_000, total: 6_912_000, cap: 7_077_888 });
  assert.deepEqual(smooth, { snapshot: 2_592_000, ssr: 0, total: 2_592_000, cap: 2_621_440 });
  assert.ok(high.total <= high.cap && smooth.total <= smooth.cap);
  assert.equal(CAUSTIC_TILE_BYTES, 65_536);
  const chart = new FlowChart();
  assert.equal(createStreamSSR({ tier: 'smooth', width: 1440, height: 900, snapshot: new T.Texture(), chart, level: 0.32 }), null);
  chart.dispose();
});

// ---------------------------------------------------------------------------
// r186 WGSL node builder binding audit (Node only, no device)
// ---------------------------------------------------------------------------

function nodeRenderer() {
  const r = new T.WebGPURenderer({ canvas: {} as HTMLCanvasElement }) as T.WebGPURenderer & { hasFeature(): boolean };
  // No device in Node: report no optional features (no float32-filterable), matching the E/1 baseline.
  r.hasFeature = () => false;
  (r.backend as unknown as { renderer: unknown }).renderer = r;
  return r;
}
function bindings(renderer: T.WebGPURenderer, object: T.Object3D, material: T.Material) {
  // r186 typings omit the builder's runtime fields; this is the documented build() entry the renderer uses.
  const b = new T.WGSLNodeBuilder(object, renderer) as unknown as {
    scene: T.Scene; camera: T.Camera; material: T.Material; build(): void; vertexShader: string; fragmentShader: string;
  };
  b.scene = new T.Scene(); b.camera = new T.PerspectiveCamera(); b.material = material;
  b.build();
  const stage = (s: string) => ({
    samplers: (s.match(/:\s*sampler(_comparison)?\s*;/g) ?? []).length,
    textures: (s.match(/:\s*texture_[a-z0-9_]+(<[^>]*>)?\s*;/g) ?? []).length,
  });
  return { vertex: stage(b.vertexShader), fragment: stage(b.fragmentShader), wgsl: b.fragmentShader };
}
// Stand-in bridge with the E/1.1 budget: SH and PMREM filtered, fog filtered,
// key visibility through a samplerless load.
function stubBridge(): LightBridge {
  const make = (filter: T.MagnificationTextureFilter) => {
    const t = new T.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
    t.magFilter = filter; t.minFilter = filter === T.NearestFilter ? T.NearestFilter : T.LinearFilter; t.needsUpdate = true;
    return t;
  };
  const sh = make(T.LinearFilter), pmrem = make(T.LinearFilter), fog = make(T.LinearFilter), cloud = make(T.NearestFilter);
  return {
    keyDir: uniform(new T.Vector3(0.3, 0.8, 0.2).normalize()) as unknown as T.Node<'vec3'>,
    keyRadiance: uniform(new T.Vector3(3, 3, 2.8)) as unknown as T.Node<'vec3'>,
    keyVisibility: (p) => (textureLoad(cloud, ivec2(p.xz.fract().mul(15))) as unknown as T.Node<'vec4'>).x,
    occlusion: () => vec4(0.5, 0.5, 1, 1),
    irradiance: (_p, d) => (texture(sh, d.xz.mul(0.5).add(0.5)) as unknown as T.Node<'vec4'>).xyz,
    reflection: (r) => (texture(pmrem, r.xz.mul(0.5).add(0.5)) as unknown as T.Node<'vec4'>).xyz,
    air: (p) => (texture(fog, p.xz.mul(0.01)) as unknown as T.Node<'vec4'>).mul(0.1),
  };
}
const within = (s: { samplers: number; textures: number }, label: string) => {
  assert.ok(s.samplers <= 6, `${label}: ${s.samplers} samplers`);
  assert.ok(s.textures <= 16, `${label}: ${s.textures} sampled textures`);
};

test('WGSL builder keeps every E3 stage within 6 samplers and 16 textures', () => {
  const renderer = nodeRenderer(), light = stubBridge();
  const maps = createFallbackImpostorMaps(64);
  const crowns = createCrownImpostors({ light, maps, time: float(0), capacity: 4 });
  crowns.setCrown(0, 80, 20, 5, 9, 0.4, 3, 1, 0.2, 0.6, 0.2, 0.1, 0.5);
  crowns.commit(1);
  const crown = bindings(renderer, crowns.mesh, crowns.material);
  within(crown.vertex, 'impostor vertex'); within(crown.fragment, 'impostor fragment');
  assert.equal(crown.vertex.samplers, 0, 'impostor vertex is samplerless');
  assert.deepEqual(crown.fragment, { samplers: 4, textures: 5 }, 'impostor includes a samplerless visibility binding');
  for (const tier of ['high', 'smooth'] as const) {
    const variant = createCrownImpostors({
      light, maps: productionImpostorMaps(tier, maps.albedoCoverage, maps.normalDepth), time: float(0), capacity: 4,
    });
    const stages = bindings(renderer, variant.mesh, variant.material);
    assert.deepEqual(stages.vertex, { samplers: 0, textures: 0 }, tier);
    assert.deepEqual(stages.fragment, { samplers: 4, textures: 5 }, tier);
    variant.dispose();
  }
  assert.match(crown.wgsl, /textureSampleGrad\(/, 'shared explicit gradients across views');
  assert.match(crown.wgsl, /texture_2d_array<f32>/, 'archetype arrays');
  assert.match(crown.wgsl, /crownDepthWeights\(\s*vec3<f32>\(/, 'the crown fragment uses three-view depth weighting');
  assert.match(crown.wgsl, /let lower = heights >= vec3f\(-1\.0\);/);
  assert.match(crown.wgsl, /let upper = heights <= vec3f\(1\.0\);/);
  assert.match(crown.wgsl, /let activeWeights = select\(vec3f\(0\.0\), validity, usable\);/);
  assert.match(crown.wgsl, /let activeHeights = select\(vec3f\(-2\.0\), heights, usable\);/);

  const snapshot = new T.RenderTarget(960, 600, { type: T.HalfFloatType });
  const ssrTarget = new T.RenderTarget(960, 600, { type: T.UnsignedByteType, magFilter: T.NearestFilter, minFilter: T.NearestFilter });
  const slopes = new T.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
  slopes.magFilter = T.LinearFilter; slopes.minFilter = T.LinearFilter; slopes.wrapS = slopes.wrapT = T.RepeatWrapping;
  const chart = new FlowChart(), caustics = createCausticTexture(), waterSamplers: number[] = [];
  for (const tier of ['high', 'smooth'] as const) {
    const { material } = createStreamMaterial({ light, tier, snapshot: snapshot.texture, slopes, chart,
      ssr: tier === 'high' ? ssrTarget.texture : null, time: float(1), level: float(0.32), bedHeight: float(0.1),
      bedDirect: vec3(0.1, 0.08, 0.05), bedAmbient: vec3(0.02, 0.02, 0.02), fallbackFlow: vec2(0.3, 0),
      fallbackDistance: float(1), poolMask: float(1), sheltered: float(0), canopyVisibility: float(0.6), caustics });
    const water = bindings(renderer, new T.Mesh(new T.PlaneGeometry(), material), material);
    within(water.vertex, `water ${tier} vertex`); within(water.fragment, `water ${tier} fragment`);
    assert.equal(water.fragment.samplers, tier === 'high' ? 6 : 5,
      `water ${tier}: snapshot, slope, flow, PMREM, fog${tier === 'high' ? ', bridge SH' : ''}`);
    waterSamplers.push(water.fragment.samplers);
  }
  const ssr = createStreamSSR({ tier: 'high', width: 1920, height: 1200, snapshot: snapshot.texture, chart, level: 0.32 })!;
  const ssrStage = bindings(renderer, new T.QuadMesh(ssr.material), ssr.material);
  within(ssrStage.fragment, 'SSR fragment');
  assert.equal(ssr.bytes, 2_304_000);
  const snap = createOpaqueSnapshot({ width: 1920, height: 1200, reversedDepth: true });
  const snapStage = bindings(renderer, new T.QuadMesh(snap.material), snap.material);
  within(snapStage.fragment, 'snapshot fragment');
  assert.equal(snapStage.fragment.samplers, 0, 'snapshot downsample is load-only with nearest placeholders');
  const scene = new T.RenderTarget(1920, 1200, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(1920, 1200) });
  snap.setSources(scene.texture, scene.depthTexture!);
  const boundStage = bindings(renderer, new T.QuadMesh(snap.material), snap.material);
  within(boundStage.fragment, 'snapshot fragment (bound)');
  assert.ok(boundStage.fragment.samplers <= 1, `bound linear source adds at most one sampler (${boundStage.fragment.samplers})`);
  assert.equal(snap.bytes, 4_608_000);
  const cm = new T.MeshBasicNodeMaterial();
  cm.colorNode = vec3(causticNode({ tile: caustics, bed: positionWorld, depth: float(0.3), keyDir: light.keyDir,
    slope: vec2(0, 0), time: float(0), gate: float(1), wet: float(1), tier: 'high' }));
  const causticStage = bindings(renderer, new T.Mesh(new T.PlaneGeometry(), cm), cm);
  assert.equal(causticStage.fragment.samplers, 0, 'caustic projection is samplerless');
  console.log(`[e3-optics] samplers/textures: impostor ${crown.fragment.samplers}/${crown.fragment.textures}, ` +
    `water high/smooth ${waterSamplers.join('/')}, ssr ${ssrStage.fragment.samplers}/${ssrStage.fragment.textures}, ` +
    `snapshot ${snapStage.fragment.samplers}→${boundStage.fragment.samplers} bound, ` +
    `caustic ${causticStage.fragment.samplers}/${causticStage.fragment.textures}`);
  crowns.dispose(); maps.albedoCoverage.dispose(); maps.normalDepth.dispose();
  snapshot.dispose(); scene.dispose(); ssrTarget.dispose(); ssr.dispose(); snap.dispose(); chart.dispose(); caustics.dispose(); slopes.dispose();
});

test('E3 optics sources use no Math.random', () => {
  for (const file of ['src/render/webgpu/impostors.ts', 'src/render/webgpu/stream-optics.ts']) {
    assert.doesNotMatch(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), /Math\.random/, file);
  }
});

// ---------------------------------------------------------------------------
// Opt-in Chrome WebGPU check (E3_WEBGPU=1): compile every E3 module and run
// short functional readbacks. No timing loops.
// ---------------------------------------------------------------------------

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = homedir() + '/.cache/chimpbench/playwright/node_modules/playwright-core/index.mjs';

const crownDepthCases = [
  { name: 'equal', heights: [-0.7, -0.7, -0.7], validity: [0.5, 0.25, 0.25] },
  { name: 'rear', heights: [0.5, 0, -0.5], validity: [0.5, 0.25, 0.25] },
  { name: 'inactive', heights: [-0.5, 1, 0.5], validity: [0.6, 0, 0] },
  { name: 'all rejected', heights: [-1, 0.2, 1], validity: [0, 0, 0] },
  { name: 'one out of range', heights: [-0.5, 1.01, 0], validity: [0.6, 0.4, 0] },
  { name: 'all out of range', heights: [-1.01, 1.01, 0], validity: [0.6, 0.4, 0] },
] as const;

const gpuEntry = `
import * as T from 'three/webgpu';
import { float, ivec2, screenCoordinate, texture, textureLoad, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { createCrownImpostors, createFallbackImpostorMaps, crownImpostorNodes, crownWGSL, octDecodeY,
  productionImpostorMaps } from '../src/render/webgpu/impostors';
import { FlowChart, causticNode, createCausticTexture, createOpaqueSnapshot, createStreamMaterial, createStreamSSR,
  sampleFlowChart, streamMember } from '../src/render/webgpu/stream-optics';

function bridge() {
  const make = (filter) => {
    const t = new T.DataTexture(new Uint8Array(16 * 16 * 4).fill(160), 16, 16);
    t.magFilter = filter; t.minFilter = filter; t.needsUpdate = true;
    return t;
  };
  const sh = make(T.LinearFilter), pmrem = make(T.LinearFilter), fog = make(T.LinearFilter), cloud = make(T.NearestFilter);
  return {
    keyDir: uniform(new T.Vector3(0.3, 0.8, 0.2).normalize()), keyRadiance: uniform(new T.Vector3(3, 3, 2.8)),
    keyVisibility: (p) => textureLoad(cloud, ivec2(p.xz.fract().mul(15))).x,
    occlusion: () => vec4(0.5, 0.5, 1, 1),
    irradiance: (_p, d) => texture(sh, d.xz.mul(0.5).add(0.5)).xyz,
    reflection: (r) => texture(pmrem, r.xz.mul(0.5).add(0.5)).xyz,
    air: (p) => vec4(texture(fog, p.xz.mul(0.01)).xyz.mul(0.02), 0.05),
  };
}
const f32 = (a) => new Float32Array(a);
const FLOW_CELL = 0.125;
const noObstacles = { stones: f32(0), stoneCount: 0, logs: f32(0), logCount: 0, pools: f32(0), poolCount: 0 };
const line = (hw, x0 = -50, x1 = 50) => ({ count: 2, x: f32([x0, x1]), z: f32(2), halfWidth: f32([hw, hw]), speed: f32([0.6, 0.6]) });

async function read(renderer, target, w, h) {
  const px = await renderer.readRenderTargetPixelsAsync(target, 0, 0, w, h);
  return Array.from(px);
}
function floatTarget(w, h) {
  return new T.RenderTarget(w, h, { type: T.FloatType, format: T.RGBAFormat, depthBuffer: true,
    magFilter: T.NearestFilter, minFilter: T.NearestFilter, generateMipmaps: false });
}
function quadInto(renderer, target, colorNode) {
  const m = new T.NodeMaterial(); m.fragmentNode = colorNode;
  const q = new T.QuadMesh(m);
  renderer.setRenderTarget(target); q.render(renderer); renderer.setRenderTarget(null);
  return m;
}
function sceneInto(renderer, target, scene, camera) {
  renderer.setRenderTarget(target); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.render(scene, camera);
  renderer.setRenderTarget(null);
}

export async function probe() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw Error('Chrome did not expose a WebGPU adapter');
  const device = await adapter.requestDevice();
  const problems = [], pending = [], counts = [], layouts = [];
  device.onuncapturederror = e => { problems.push(e.error.message); };
  const compile = device.createShaderModule.bind(device);
  const layout = device.createPipelineLayout.bind(device), bind = device.createBindGroupLayout.bind(device);
  const entries = new WeakMap();
  device.createBindGroupLayout = d => { const r = bind(d); entries.set(r, d.entries); return r; };
  device.createPipelineLayout = d => {
    const slots = d.bindGroupLayouts.flatMap(g => entries.get(g) || []);
    const vis = slots.filter(s => (s.visibility & GPUShaderStage.FRAGMENT) !== 0);
    const samplers = vis.filter(s => s.sampler).length, sampled = vis.filter(s => s.texture).length;
    layouts.push([samplers, sampled]);
    if (samplers > 6 || sampled > 16) problems.push('fragment layout ' + samplers + ' samplers / ' + sampled + ' textures');
    return layout(d);
  };
  device.createShaderModule = d => {
    const code = d.code;
    const samplers = (code.match(/:\\s*sampler(?:_comparison)?\\s*;/g) || []).length;
    counts.push([d.label || '', samplers]);
    const m = compile(d);
    pending.push(m.getCompilationInfo().then(info => {
      for (const msg of info.messages) if (msg.type === 'error') problems.push(msg.message + ' | ' + code.split('\\n')[msg.lineNum - 1]);
    }));
    return m;
  };
  const renderer = new T.WebGPURenderer({ device, antialias: false });
  await renderer.init();
  renderer.setSize(64, 64, false);
  const light = bridge(), out = {};

  // crown-64-center: octDecode and viewBlend at every cell centre. Float targets
  // are 16 texels wide so each row meets WebGPU's 256-byte readback alignment.
  const t8 = floatTarget(16, 8);
  const uv8 = screenCoordinate.xy.floor().add(0.5).div(8);
  quadInto(renderer, t8, vec4(crownWGSL.octDecode({ e: uv8 }), uv8.x));
  const a = await read(renderer, t8, 16, 8);
  const blend = crownWGSL.viewBlend({ e: uv8 });
  quadInto(renderer, t8, vec4(uv8.y, blend.element(0).x, blend.element(0).y, blend.element(1).z));
  const b = await read(renderer, t8, 16, 8);
  let dirErr = 0, cellErr = 0, wErr = 0; const seen = new Set(); const d = [0, 0, 0];
  for (let k = 0; k < 128; k++) {
    if (k % 16 >= 8) continue;
    const u = a[k * 4 + 3], v = b[k * 4];
    octDecodeY(u, v, d);
    dirErr = Math.max(dirErr, Math.hypot(a[k * 4] - d[0], a[k * 4 + 1] - d[1], a[k * 4 + 2] - d[2]));
    cellErr = Math.max(cellErr, Math.abs(b[k * 4 + 1] - (u * 8 - 0.5)), Math.abs(b[k * 4 + 2] - (v * 8 - 0.5)));
    wErr = Math.max(wErr, Math.abs(b[k * 4 + 3] - 1));
    seen.add(b[k * 4 + 1] + ',' + b[k * 4 + 2]);
  }
  out.crown64 = { dirErr, cellErr, wErr, cells: seen.size };

  const depthTarget = floatTarget(16, 1);
  out.crownDepth = [];
  for (const { heights, validity } of ${JSON.stringify(crownDepthCases)}) {
    const depthBlend = crownWGSL.depthWeights({ heights: vec3(...heights), validity: vec3(...validity) });
    const material = quadInto(renderer, depthTarget, vec4(depthBlend, 1));
    const pixel = await read(renderer, depthTarget, 16, 1);
    out.crownDepth.push(pixel.slice(0, 3));
    material.dispose();
  }
  depthTarget.dispose();

  // Crown compile (High and Smooth descriptors) and normal-NaN at eye offset (24, -70, 12).
  const fb = createFallbackImpostorMaps(64);
  const cam = new T.PerspectiveCamera(30, 1, 0.1, 500);
  const centre = new T.Vector3(3, 20, -4);
  cam.position.copy(centre).add(new T.Vector3(24, -70, 12)); cam.lookAt(centre); cam.updateMatrixWorld();
  const t32 = floatTarget(32, 32);
  for (const tier of ['high', 'smooth']) {
    const crowns = createCrownImpostors({ light, maps: productionImpostorMaps(tier, fb.albedoCoverage, fb.normalDepth), time: float(1), capacity: 2 });
    crowns.setCrown(0, centre.x, centre.y, centre.z, 6, 0.4, 3, 1, 0.2, 0.6, 0.2, 0.1, 0.5); crowns.commit(1);
    const s = new T.Scene(); s.add(crowns.mesh); sceneInto(renderer, t32, s, cam); crowns.dispose();
  }
  const nodes = crownImpostorNodes({ light, maps: fb, time: float(1),
    crown: uniform(new T.Vector4(centre.x, centre.y, centre.z, 6)), meta: uniform(new T.Vector4(0.4, 3, 1, 0.2)),
    tint: uniform(new T.Vector4(0.6, 0.2, 0.1, 0.5)) });
  // Raw fragment output: a colour node would clamp the downward (negative y) normals.
  const nm = new T.NodeMaterial();
  nm.positionNode = nodes.position; nm.fragmentNode = vec4(nodes.normal, nodes.weight.max(1e-3)); nm.side = T.DoubleSide;
  const ns = new T.Scene(), nq = new T.Mesh(new T.PlaneGeometry(2, 2), nm); nq.frustumCulled = false; ns.add(nq);
  sceneInto(renderer, t32, ns, cam);
  const n = await read(renderer, t32, 32, 32);
  let covered = 0, bad = 0;
  for (let k = 0; k < 32 * 32; k++) {
    if (n[k * 4 + 3] <= 0) continue;
    covered++;
    const len = Math.hypot(n[k * 4], n[k * 4 + 1], n[k * 4 + 2]);
    if (!Number.isFinite(len) || Math.abs(len - 1) > 1e-3) { if (bad < 4) out.badSamples = [...(out.badSamples || []), n.slice(k * 4, k * 4 + 4)]; bad++; }
  }
  out.normals = { covered, bad };

  // dry: caustics on dry support are exactly 1; wet support is lit.
  const caustics = createCausticTexture(), t4 = floatTarget(16, 4);
  const bed = vec3(screenCoordinate.x.mul(0.37), 0, screenCoordinate.y.mul(0.41));
  const co = { tile: caustics, bed, keyDir: light.keyDir, slope: vec2(0, 0), time: float(2), gate: float(1), tier: 'high' };
  quadInto(renderer, t4, vec4(causticNode({ ...co, depth: float(0.08), wet: float(0) }),
    causticNode({ ...co, depth: float(0.3), wet: float(1) }), causticNode({ ...co, depth: float(0.3), wet: float(0) }), 1));
  const c = await read(renderer, t4, 16, 4);
  let dryOff = 0, wetMin = 9, wetMax = 0;
  for (let k = 0; k < 64; k++) {
    dryOff = Math.max(dryOff, Math.abs(c[k * 4] - 1), Math.abs(c[k * 4 + 2] - 1));
    wetMin = Math.min(wetMin, c[k * 4 + 1]); wetMax = Math.max(wetMax, c[k * 4 + 1]);
  }
  out.dry = { dryOff, wetMin, wetMax };

  // channel-end: the GPU chart and stream bitset agree that an open end is dry.
  const chart = new FlowChart();
  chart.build({ count: 2, x: f32([-1, 1]), z: f32(2), halfWidth: f32([0.5, 0.5]), speed: f32([1, 1]) }, noObstacles, -16, -16);
  const farQ = vec2(15.0625, 0.0625), midQ = vec2(0.0625, 0.0625);
  quadInto(renderer, t4, vec4(sampleFlowChart(chart, farQ, vec2(0, 0), float(-1)).distance, streamMember(chart, farQ),
    sampleFlowChart(chart, midQ, vec2(0, 0), float(-1)).distance, streamMember(chart, midQ)));
  const e = await read(renderer, t4, 16, 4);
  out.channelEnd = { far: e[0], farMember: e[1], mid: e[2], midMember: e[3] };

  // Snapshot pass (bound linear source) and a constant Z = 7 snapshot for SSR and refraction.
  const view = new T.PerspectiveCamera(50, 128 / 96, 0.1, 100);
  view.position.set(0, 2, 5); view.lookAt(0, 0.32, 0); view.updateMatrixWorld(); view.updateProjectionMatrix();
  const sceneRT = new T.RenderTarget(128, 96, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(128, 96) });
  sceneInto(renderer, sceneRT, new T.Scene(), view);
  const snapPass = createOpaqueSnapshot({ width: 128, height: 96, reversedDepth: false });
  snapPass.setSources(sceneRT.texture, sceneRT.depthTexture);
  snapPass.render(renderer, view);
  const snap = new T.RenderTarget(64, 48, { type: T.HalfFloatType, depthBuffer: false, magFilter: T.LinearFilter, minFilter: T.LinearFilter });
  quadInto(renderer, snap, vec4(0.3, 0.25, 0.2, 7));

  // pool-only: an open pool with no registered SSR pool and no stream bits misses everywhere.
  const pool = { ...noObstacles, pools: f32([0, 0, 8]), poolCount: 1 };
  chart.build({ count: 0, x: f32(0), z: f32(0), halfWidth: f32(0), speed: f32(0) }, pool, -16, -16);
  const ssr = createStreamSSR({ tier: 'high', width: 128, height: 96, snapshot: snap.texture, chart, level: 0.32 });
  const hits = async () => {
    ssr.render(renderer, view, 1);
    const w = await read(renderer, ssr.target, 64, 48);
    let h = 0;
    for (let k = 0; k < 64 * 48; k++) if (!(w[k * 4] === 255 && w[k * 4 + 1] === 255 && w[k * 4 + 2] === 255 && w[k * 4 + 3] === 255)) h++;
    return h;
  };
  const poolHits = await hits();
  chart.build(line(3), noObstacles, -16, -16);
  out.ssr = { poolHits, streamHits: await hits() };

  // Water High (SH) and Smooth, plus refraction mode at the screen centre.
  const slopes = new T.DataTexture(new Uint8Array(16 * 16 * 4).fill(128), 16, 16);
  slopes.magFilter = slopes.minFilter = T.LinearFilter; slopes.wrapS = slopes.wrapT = T.RepeatWrapping; slopes.needsUpdate = true;
  const plane = new T.PlaneGeometry(40, 40); plane.rotateX(-Math.PI / 2); plane.translate(0, 0.32, 0);
  const t3 = floatTarget(32, 32);
  const water = (tier, mode) => {
    const { material, nodes } = createStreamMaterial({ light, tier, snapshot: snap.texture, slopes, chart,
      ssr: tier === 'high' ? ssr.target.texture : null, time: float(1), level: float(0.32), bedHeight: float(0.1),
      bedDirect: vec3(0.1, 0.08, 0.05), bedAmbient: vec3(0.02, 0.02, 0.02), fallbackFlow: vec2(0.3, 0),
      fallbackDistance: float(1), poolMask: float(1), sheltered: float(0), canopyVisibility: float(0.6), caustics });
    if (mode) material.colorNode = vec4(nodes.refractMode, nodes.caustic, 0, 1);
    const s = new T.Scene(), m = new T.Mesh(plane, material); m.frustumCulled = false; s.add(m);
    sceneInto(renderer, t3, s, view);
    return read(renderer, t3, 32, 32);
  };
  const finite = (px) => { let f = 0, all = 0; for (let k = 0; k < px.length; k += 4) if (px[k + 3] > 0) { all++; if ([0, 1, 2].every(i => Number.isFinite(px[k + i]) && px[k + i] >= 0)) f++; } return [f, all]; };
  out.water = { high: finite(await water('high', false)), smooth: finite(await water('smooth', false)) };
  const centreMode = (px) => px[(16 * 32 + 16) * 4];
  chart.build(line(3), noObstacles, -16, -16);
  const wide = centreMode(await water('high', true));
  chart.build(line(0.3), noObstacles, -16, -16);
  const narrow = centreMode(await water('high', true));
  out.refract = { wide, narrow };

  // Astra R2 geometry: 33² output read at its centre texel, 50° square camera at
  // (0,2,5) looking at the origin, water Y=0, bed Y=-0.25, 64² snapshot at Z=7.
  // The centre ray meets Z=7 at (0,-0.6,-1.5), so the bed candidate sits 1.5 m
  // behind the receiver at (0,0).
  const eye = new T.PerspectiveCamera(50, 1, 0.1, 100);
  eye.position.set(0, 2, 5); eye.lookAt(0, 0, 0); eye.updateMatrixWorld(); eye.updateProjectionMatrix();
  const snap64 = new T.RenderTarget(64, 64, { type: T.HalfFloatType, depthBuffer: false, magFilter: T.LinearFilter, minFilter: T.LinearFilter });
  const oddRed = uniform(0), odd = screenCoordinate.x.floor().mod(2).greaterThan(0.5);
  const fill = (stripe) => quadInto(renderer, snap64,
    stripe ? odd.select(vec4(oddRed, 0.25, 0.2, 40), vec4(0.3, 0.25, 0.2, 7)) : vec4(0.3, 0.25, 0.2, 7));
  const water0 = new T.PlaneGeometry(40, 40); water0.rotateX(-Math.PI / 2);
  const t33 = floatTarget(33, 33);
  const probeCentre = async (color) => {
    const { material, nodes } = createStreamMaterial({ light, tier: 'high', snapshot: snap64.texture, slopes, chart, ssr: null,
      time: float(1), level: float(0), bedHeight: float(-0.25), bedDirect: vec3(0.1, 0.08, 0.05), bedAmbient: vec3(0.02, 0.02, 0.02),
      fallbackFlow: vec2(0.3, 0), fallbackDistance: float(1), poolMask: float(1), sheltered: float(0), canopyVisibility: float(0.6), caustics });
    material.fragmentNode = color ? vec4(nodes.color, 1) : vec4(nodes.refractMode, nodes.caustic, nodes.path, 1);
    const s = new T.Scene(), m = new T.Mesh(water0, material); m.frustumCulled = false; s.add(m);
    sceneInto(renderer, t33, s, eye);
    const px = Array.from(await renderer.readRenderTargetPixelsAsync(t33, 16, 16, 1, 1)).slice(0, 4);
    material.dispose();
    return px;
  };
  const spans = (zs, hw, connected) => ({ count: zs.length * 2, x: f32(zs.flatMap(() => [-20, 20])), z: f32(zs.flatMap(z => [z, z])),
    halfWidth: f32(zs.flatMap(() => [hw, hw])), speed: f32(zs.flatMap(() => [0.6, 0.6])), connected: connected && new Uint8Array(connected) });
  const none = { count: 0, x: f32(0), z: f32(0), halfWidth: f32(0), speed: f32(0) };
  const pools = (...p) => ({ ...noObstacles, pools: f32(p.flat()), poolCount: p.length });
  const geo = {};
  const mode = async (key, spline, obstacles, ox = -16, oz = -16, depth = null) => {
    chart.build(spline, obstacles, ox, oz, depth);
    geo[key] = await probeCentre(false);
  };
  fill(false);
  await mode('wide', line(3, -20, 20), noObstacles);
  await mode('narrow', line(0.3, -20, 20), noObstacles);
  await mode('pool', none, pools([0, 0, 0.45]));
  await mode('bigPool', none, pools([0, 0, 3]));
  await mode('twoPools', none, pools([0, 0, 0.45], [0, -1.5, 0.45]));
  await mode('twoStreams', spans([0, -1.5], 0.45, [1, 0, 1]), noObstacles);
  await mode('narrowShifted', line(0.3, -20, 20), noObstacles, -16, -0.5);
  await mode('poolToStream', line(0.45, -20, 20), pools([0, -1.5, 1.2]));
  // One dry cell (128,128) among wet neighbours. The origin shift puts the
  // receiver (0,0) a quarter cell from that cell's centre, so a filtered B
  // read blends in 44% wet neighbours and would come out positive.
  const o4 = -16 - FLOW_CELL / 4, dryCell = 128 * 256 + 128;
  await mode('stone', line(3, -20, 20), { ...noObstacles, stones: f32([FLOW_CELL / 4, FLOW_CELL / 4, 0.04]), stoneCount: 1 }, o4, o4);
  out.stoneB = chart.data[dryCell * 4 + 2];
  const depth = new Float32Array(256 * 256).fill(0.25);
  depth[dryCell] = 0;
  await mode('zeroDepth', line(3, -20, 20), noObstacles, o4, o4, depth);
  out.zeroDepthB = chart.data[dryCell * 4 + 2];
  depth[dryCell] = NaN;
  await mode('failedDepth', line(3, -20, 20), noObstacles, o4, o4, depth);
  out.failedDepthB = chart.data[dryCell * 4 + 2];
  out.geo = geo;

  // Background stripe: odd snapshot columns at Z=40; only their red changes.
  chart.build(line(3, -20, 20), noObstacles, -16, -16);
  const key = light.keyRadiance.value.clone();
  light.keyRadiance.value.set(0, 0, 0);
  oddRed.value = 0; fill(true); const red0 = await probeCentre(true);
  oddRed.value = 6; fill(true); const red6 = await probeCentre(true);
  const stripeMode = await probeCentre(false);
  light.keyRadiance.value.copy(key);
  out.stripe = { red0: red0[0], red6: red6[0], mode: stripeMode[0], path: stripeMode[2] };

  await device.queue.onSubmittedWorkDone();
  await Promise.all(pending);
  out.peakFragmentSamplers = Math.max(...layouts.map(l => l[0]));
  out.peakFragmentTextures = Math.max(...layouts.map(l => l[1]));
  out.modules = counts.length;
  out.problems = problems;
  renderer.dispose();
  return out;
}
`;

test('E3 WebGPU modules compile and pass functional readbacks in Chrome (E3_WEBGPU=1)', {
  skip: process.env.E3_WEBGPU !== '1' ? 'set E3_WEBGPU=1 to run the Chrome WebGPU check'
    : !(existsSync(chrome) && existsSync(playwright)) && 'needs installed Chrome and cached Playwright',
  timeout: 180_000,
}, async t => {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const name = process.cwd() + '/tests/render-env-e3-optics-fixture.ts';
  const result = await build({
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    plugins: [{ name: 'e3-webgpu', resolveId: (id: string) => id === name ? name : null, load: (id: string) => id === name ? gpuEntry : null }],
    build: { write: false, minify: false, lib: { entry: name, formats: ['es'] } },
  });
  if (!Array.isArray(result)) throw Error('Expected in-memory ESM output');
  const js = (result[0].output[0] as { code: string }).code;
  const browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  page.on('console', (msg: { type(): string; text(): string }) => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 500)); });
  await page.route('**/*', (r: { request(): { url(): string }; fulfill(x: { contentType: string; body: string }): Promise<void> }) =>
    r.request().url().endsWith('.js') ? r.fulfill({ contentType: 'text/javascript', body: js })
      : r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto('http://localhost/');
  type Out = {
    crown64: { dirErr: number; cellErr: number; wErr: number; cells: number };
    crownDepth: number[][];
    normals: { covered: number; bad: number };
    dry: { dryOff: number; wetMin: number; wetMax: number };
    channelEnd: { far: number; farMember: number; mid: number; midMember: number };
    ssr: { poolHits: number; streamHits: number };
    water: { high: [number, number]; smooth: [number, number] };
    refract: { wide: number; narrow: number };
    geo: Record<'wide' | 'narrow' | 'pool' | 'bigPool' | 'twoPools' | 'twoStreams' | 'narrowShifted' | 'poolToStream' |
      'stone' | 'zeroDepth' | 'failedDepth', [number, number, number, number]>;
    stripe: { red0: number; red6: number; mode: number; path: number };
    stoneB: number; zeroDepthB: number; failedDepthB: number;
    peakFragmentSamplers: number; peakFragmentTextures: number; modules: number; problems: string[];
  };
  const r: Out = await page.evaluate("import('/e3.js').then(m=>m.probe())").catch((e: Error) => {
    throw Error([e.message, ...errors.slice(0, 4)].join('\n'));
  });
  t.diagnostic(JSON.stringify(r));
  t.diagnostic(errors.slice(0, 6).join(' || '));
  assert.deepEqual([...r.problems, ...errors].slice(0, 5), [], 'zero compiler and validation errors');
  assert.ok(r.modules >= 10, `compiled ${r.modules} shader modules`);
  assert.ok(r.peakFragmentSamplers <= 6 && r.peakFragmentTextures <= 16, `peak ${r.peakFragmentSamplers} samplers / ${r.peakFragmentTextures} textures`);
  assert.equal(r.crown64.cells, 64, 'all 64 cells');
  assert.equal(r.crownDepth.length, crownDepthCases.length);
  for (const [i, { name, heights, validity }] of crownDepthCases.entries()) {
    const expected = crownDepthWeights(heights, validity);
    expected.forEach((weight, channel) => close(r.crownDepth[i][channel], weight, 1e-6, `depth parity ${name} view ${channel}`));
  }
  assert.ok(r.crown64.dirErr <= 1e-5 && r.crown64.cellErr <= 1e-4 && r.crown64.wErr <= 1e-5, `crown centres ${JSON.stringify(r.crown64)}`);
  assert.ok(r.normals.covered > 20 && r.normals.bad === 0, `crown normals ${JSON.stringify(r.normals)}`);
  assert.equal(r.dry.dryOff, 0, 'dry caustic is exactly 1');
  assert.ok(r.dry.wetMin >= 0.6 && r.dry.wetMax <= 1.65 && r.dry.wetMax > 1, `wet caustic ${JSON.stringify(r.dry)}`);
  assert.ok(r.channelEnd.far <= 0 && r.channelEnd.farMember === 0 && r.channelEnd.mid > 0.4 && r.channelEnd.midMember === 1,
    `channel end ${JSON.stringify(r.channelEnd)}`);
  assert.equal(r.ssr.poolHits, 0, 'pool-only chart with no registered pool never hits');
  assert.ok(r.ssr.streamHits > 0, `stream chart hits (${r.ssr.streamHits})`);
  for (const tier of ['high', 'smooth'] as const) {
    const [ok, all] = r.water[tier];
    assert.ok(all > 0 && ok === all, `water ${tier} finite ${ok}/${all}`);
  }
  assert.ok(r.refract.wide > 0, `wide channel refracts the snapshot (mode ${r.refract.wide})`);
  assert.equal(r.refract.narrow, 0, 'narrow channel rejects the dry bank sample and uses the analytic bed');
  // Astra R2: [mode, caustic, path] at the centre receiver.
  const g = r.geo;
  assert.equal(g.wide[0], 2, `wide channel control refracts (${g.wide})`);
  assert.equal(g.bigPool[0], 2, `one large pool is one body (${g.bigPool})`);
  for (const k of ['narrow', 'pool', 'twoPools', 'twoStreams', 'narrowShifted', 'poolToStream'] as const) {
    assert.equal(g[k][0], 0, `${k}: bed sample outside the receiver's water body falls back to analytic (${g[k]})`);
  }
  assert.ok(Math.abs(g.twoPools[2] - g.narrow[2]) < 1e-4, `analytic path ${g.twoPools[2]} matches the narrow control ${g.narrow[2]}`);
  assert.ok(g.wide[1] !== 1, `wet receiver is caustic-lit (${g.wide[1]})`);
  assert.ok(r.stoneB < 0 && r.zeroDepthB === -0.0625 && r.failedDepthB === -0.0625,
    `dry cell B: stone ${r.stoneB}, zero depth ${r.zeroDepthB}, failed depth ${r.failedDepthB}`);
  for (const k of ['stone', 'zeroDepth', 'failedDepth'] as const) {
    assert.equal(g[k][1], 1, `${k}: dry receiver with wet neighbours keeps caustic exactly 1 (${g[k]})`);
    assert.equal(g[k][0], 0, `${k}: dry receiver never refracts`);
  }
  assert.equal(r.stripe.mode, 2, 'stripe receiver still refracts the near bed');
  assert.equal(r.stripe.red6, r.stripe.red0, `distant Z=40 red never reaches the foreground (${JSON.stringify(r.stripe)})`);
});
