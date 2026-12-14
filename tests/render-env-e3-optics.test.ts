import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as T from 'three/webgpu';
import { float, ivec2, positionWorld, texture, textureLoad, uniform, vec2, vec3, vec4 } from 'three/tsl';
import {
  IMPOSTOR_CAP_BYTES, IMPOSTOR_GRID, compressedArrayBytes, createCrownImpostors, createFallbackImpostorMaps,
  fallbackImpostorBytes, foldOct01, frameDirection, frameUV, impostorActive, impostorBytes, impostorFade,
  octDecodeY, octEncodeY, viewBlend,
} from '../src/render/webgpu/impostors';
import {
  CAUSTIC_MAX, CAUSTIC_MIN, CAUSTIC_SIZE, CAUSTIC_TILE_BYTES, FLOW_CHART_BYTES, FLOW_CHART_CELL_M, FLOW_CHART_SIZE,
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

test('8×8 view grid blends 3 neighbours with unit barycentric weights', () => {
  const o = new Array(9).fill(0);
  for (let i = 0; i <= 70; i++) for (let j = 0; j <= 70; j++) {
    const u = i / 70, v = j / 70;
    viewBlend(u, v, o);
    const sum = o[6] + o[7] + o[8];
    close(sum, 1, 1e-12, 'Σw');
    let ru = 0, rv = 0;
    for (let k = 0; k < 3; k++) {
      assert.ok(o[6 + k] >= -1e-12, 'non-negative weight');
      assert.ok(o[2 * k] >= 0 && o[2 * k] < IMPOSTOR_GRID && o[2 * k + 1] >= 0 && o[2 * k + 1] < IMPOSTOR_GRID, 'in grid');
      ru += o[6 + k] * o[2 * k] / 7; rv += o[6 + k] * o[2 * k + 1] / 7;
    }
    close(ru, u, 1e-12, 'barycentric u'); close(rv, v, 1e-12, 'barycentric v');
  }
});

test('frame projection centres on-axis rays and rejects back projections', () => {
  const d = [0, 0, 0], out = [0, 0, 0, 0];
  for (const [ix, iy] of [[3, 4], [0, 3], [7, 7], [5, 1]]) {
    frameDirection(ix, iy, d);
    frameUV(d[0] * 5, d[1] * 5, d[2] * 5, -d[0], -d[1], -d[2], ix, iy, 0, 0.01, out);
    close(out[0], 0.5, 1e-9, 'u'); close(out[1], 0.5, 1e-9, 'v');
    assert.equal(out[2], 1, 'valid'); assert.equal(out[3], 1, 'inside');
    frameUV(-d[0] * 5, -d[1] * 5, -d[2] * 5, d[0], d[1], d[2], ix, iy, 0, 0.01, out);
    assert.equal(out[2], 0, 'ray leaving the frame face is an invalid back projection');
  }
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
  assert.equal(crown.fragment.samplers, 4, 'impostor: albedo/coverage + normal/depth + bridge SH + fog');
  assert.match(crown.wgsl, /textureSampleGrad\(/, 'shared explicit gradients across views');
  assert.match(crown.wgsl, /texture_2d_array<f32>/, 'archetype arrays');

  const snapshot = new T.RenderTarget(960, 600, { type: T.HalfFloatType });
  const ssrTarget = new T.RenderTarget(960, 600, { type: T.UnsignedByteType, magFilter: T.NearestFilter, minFilter: T.NearestFilter });
  const slopes = new T.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
  slopes.magFilter = T.LinearFilter; slopes.minFilter = T.LinearFilter; slopes.wrapS = slopes.wrapT = T.RepeatWrapping;
  const chart = new FlowChart(), caustics = createCausticTexture();
  for (const tier of ['high', 'smooth'] as const) {
    const { material } = createStreamMaterial({ light, tier, snapshot: snapshot.texture, slopes, chart,
      ssr: tier === 'high' ? ssrTarget.texture : null, time: float(1), level: float(0.32), bedHeight: float(0.1),
      bedDirect: vec3(0.1, 0.08, 0.05), bedAmbient: vec3(0.02, 0.02, 0.02), fallbackFlow: vec2(0.3, 0),
      fallbackDistance: float(1), poolMask: float(1), sheltered: float(0), canopyVisibility: float(0.6), caustics });
    const water = bindings(renderer, new T.Mesh(new T.PlaneGeometry(), material), material);
    within(water.vertex, `water ${tier} vertex`); within(water.fragment, `water ${tier} fragment`);
    assert.equal(water.fragment.samplers, 5, `water ${tier}: snapshot, slope, flow, PMREM, fog`);
  }
  const ssr = createStreamSSR({ tier: 'high', width: 1920, height: 1200, snapshot: snapshot.texture, chart, level: 0.32 })!;
  const ssrStage = bindings(renderer, new T.QuadMesh(ssr.material), ssr.material);
  within(ssrStage.fragment, 'SSR fragment');
  assert.equal(ssr.bytes, 2_304_000);
  const snap = createOpaqueSnapshot({ width: 1920, height: 1200, reversedDepth: true });
  const snapStage = bindings(renderer, new T.QuadMesh(snap.material), snap.material);
  within(snapStage.fragment, 'snapshot fragment');
  assert.equal(snapStage.fragment.samplers, 0, 'snapshot downsample is load-only');
  assert.equal(snap.bytes, 4_608_000);
  const cm = new T.MeshBasicNodeMaterial();
  cm.colorNode = vec3(causticNode({ tile: caustics, bed: positionWorld, depth: float(0.3), keyDir: light.keyDir,
    slope: vec2(0, 0), time: float(0), gate: float(1), tier: 'high' }));
  const causticStage = bindings(renderer, new T.Mesh(new T.PlaneGeometry(), cm), cm);
  assert.equal(causticStage.fragment.samplers, 0, 'caustic projection is samplerless');
  console.log(`[e3-optics] samplers/textures: impostor ${crown.fragment.samplers}/${crown.fragment.textures}, ` +
    `ssr ${ssrStage.fragment.samplers}/${ssrStage.fragment.textures}, snapshot ${snapStage.fragment.samplers}/${snapStage.fragment.textures}, ` +
    `caustic ${causticStage.fragment.samplers}/${causticStage.fragment.textures}`);
  crowns.dispose(); maps.albedoCoverage.dispose(); maps.normalDepth.dispose();
  snapshot.dispose(); ssrTarget.dispose(); ssr.dispose(); snap.dispose(); chart.dispose(); caustics.dispose(); slopes.dispose();
});

test('E3 optics sources use no Math.random', () => {
  for (const file of ['src/render/webgpu/impostors.ts', 'src/render/webgpu/stream-optics.ts']) {
    assert.doesNotMatch(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), /Math\.random/, file);
  }
});
