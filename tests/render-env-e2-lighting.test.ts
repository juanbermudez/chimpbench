import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, normalWorld, positionWorld, uniform, vec3 } from 'three/tsl';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import {
  CSM_CACHE_HIGH, CSM_MAPS_HIGH, CSM_MAP_SMOOTH, CSM_POOL_HIGH, CSM_POOL_SMOOTH, CONTACT_RANGE_M, CONTACT_STEPS,
  CONTACT_STEP_M, CascadeFitter, CascadeUniforms, PCSS_BLOCKERS, PCSS_TAPS, StaticCascadeCache, VISIBLE_REV_WGSL,
  cascadeWeights, contactTrace, createShadowTextures, csmCustomSplits, keyVisibilityNode, pcssBias, penumbraRadius,
  planSplits, quantizeSpan, restoreStaticDepth, reverseZToViewZ, scheduleCascade, searchRadius, shadowBytes,
  snapTexel, validateAgainstStock, vogelDisk, type CascadeStep,
} from '../src/render/webgpu/shadows-csm';
import {
  GTAO_HEIGHT, GTAO_MAX_PX, GTAO_WIDTH, GtaoCompute, arc, arcMoment, bilateralAccept, gtaoBytes, multiBounce,
  occlusionNode, oct01, octDecode01, radiusFade, screenRadius, sliceAngle, specularOcclusion, stepFraction,
} from '../src/render/webgpu/gtao-compute';
import {
  SH_ATLAS_BYTES, SH_ATLAS_DEPTH, SH_DIRS, SH_DIRECTIONS, SH_NX, SH_NY, SH_NZ, SH_PROBES, SH_QUADRATURE,
  SH_SLAB_DEPTH, ShVolumeCPU, ShVolumeGPU, atlasIndex, gridMin, irradianceEvaluator, packProbe, projectRadiance,
  shFromVertical, shIrradiance, shScratchBytes, supportWeight, unpackProbe, type ProbeLight, type ProbeSite,
} from '../src/render/webgpu/gi-probes';
import {
  ATMOSPHERE_POOL_HIGH, ATMOSPHERE_POOL_SMOOTH, CLOUD_EXTENT, CloudSheet, FROXEL_HIGH, FroxelFog, airEvaluator,
  analyticTail, atmosphereBytes, cloudBytes, cloudProject, cloudSheet, cloudSpeed, cloudTransmittance, dawnEnvelope,
  dualPhase, extinction, froxelBytes, hg, integrateColumn, sigmaT, sliceDepth, sliceIndex, sliceJitter, temporalWeight,
} from '../src/render/webgpu/froxel-fog';

const MIB = 1_048_576;
const close = (a: number, b: number, eps: number, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b} (eps ${eps})`);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function randomUnit(r: () => number): [number, number, number] {
  const y = 2 * r() - 1, a = 2 * Math.PI * r(), s = Math.sqrt(1 - y * y);
  return [s * Math.cos(a), y, s * Math.sin(a)];
}

// ---------------------------------------------------------------- GPU ledger

test('E2 lighting allocations match the §1 ledger byte formulas', () => {
  assert.equal(shadowBytes(false), 1280 ** 2 * 4 + 2 * 896 ** 2 * 4 + 768 ** 2 * 4);
  assert.equal(shadowBytes(false), 15_335_424);
  assert.equal(shadowBytes(false) / MIB, 14.625);
  assert.ok(shadowBytes(false) <= CSM_POOL_HIGH);
  assert.equal(shadowBytes(true), 4 * MIB);
  assert.ok(shadowBytes(true) <= CSM_POOL_SMOOTH);
  assert.deepEqual([...CSM_MAPS_HIGH, CSM_CACHE_HIGH, CSM_MAP_SMOOTH], [1280, 896, 768, 896, 1024]);

  assert.equal(gtaoBytes(false), 2 * 960 * 600 * 4);
  assert.ok(gtaoBytes(false) <= 4.5 * MIB);
  assert.equal(gtaoBytes(true), 0);

  assert.equal(SH_ATLAS_DEPTH, 238);
  assert.equal(SH_ATLAS_BYTES, 32 * 8 * 238 * 8);
  assert.equal(SH_ATLAS_BYTES, 487_424);

  assert.equal(froxelBytes(false), 3 * 96 * 54 * 48 * 8);
  assert.equal(froxelBytes(false), 5_971_968);
  assert.equal(froxelBytes(true), 746_496);
  assert.equal(cloudBytes(), 65_536);
  assert.equal(shScratchBytes(false), 1024 * 7 * 16);
  assert.equal(shScratchBytes(true), 512 * 7 * 16);
  assert.equal(atmosphereBytes(false), 5_971_968 + 487_424 + 114_688 + 65_536);
  assert.ok(atmosphereBytes(false) <= ATMOSPHERE_POOL_HIGH, 'High fog + SH + cloud pool');
  assert.ok(atmosphereBytes(true) <= ATMOSPHERE_POOL_SMOOTH, 'Smooth fog + SH + cloud pool');
});

// ---------------------------------------------------------------- CSM

test('CSM splits: [near,10] [10,46] [46,180], normalised breaks, overlap and short frusta', () => {
  const p = planSplits(0.1, 1000);
  assert.deepEqual(p.near, [0.1, 10, 46]);
  assert.deepEqual(p.far, [10, 46, 180]);
  assert.deepEqual(p.breaks, [10 / 180, 46 / 180, 1]);
  close(p.fitNear[1], 10 - 0.1 * 9.9, 1e-12, 'C1 overlap');
  close(p.fitNear[2], 46 - 0.1 * 36, 1e-12, 'C2 overlap');
  assert.equal(p.fitNear[0], 0.1);
  const short = planSplits(0.1, 30);
  assert.equal(short.active, 2);
  assert.deepEqual(short.breaks, [10 / 30, 1]);
  assert.deepEqual(short.far, [10, 30]);
  const tiny = planSplits(0.1, 8);
  assert.equal(tiny.active, 1);
  assert.deepEqual(tiny.breaks, [1]);
  const single = planSplits(0.1, 1000, true);
  assert.equal(single.active, 1);
  assert.deepEqual([single.near[0], single.far[0]], [0.1, 180]);
  const padded: number[] = [];
  csmCustomSplits(3, 0.1, 30, padded);
  assert.deepEqual(padded, [10 / 30, 1, 1]);
});

test('CSM adapter matches an unjittered stock CSMShadowNode before and after resize', () => {
  const camera = new T.PerspectiveCamera(55, 1.6, 0.1, 900);
  camera.position.set(3, 7, 11); camera.lookAt(0, 1, 0); camera.updateMatrixWorld();
  const make = () => new CSMShadowNode(new T.DirectionalLight(), {
    cascades: 3, maxFar: 180, lightMargin: 220, mode: 'custom', customSplitsCallback: csmCustomSplits,
  });
  assert.ok(validateAgainstStock(make(), camera) < 1e-4);
  camera.aspect = 0.75; camera.fov = 40; camera.updateProjectionMatrix();
  assert.ok(validateAgainstStock(make(), camera) < 1e-4);
  camera.far = 35; camera.updateProjectionMatrix();
  assert.ok(validateAgainstStock(make(), camera) < 1e-4, 'short frustum with a collapsed cascade');
});

test('CSM fit: span quantised up to 0.25 m, centre snapped to span / mapSize, slices inside the light frustum', () => {
  const camera = new T.PerspectiveCamera(50, 1.6, 0.1, 1000);
  const key = new T.Vector3(0.4, 0.8, -0.3).normalize(), fitter = new CascadeFitter();
  const centres: number[][] = [];
  for (const dx of [0, 0.013, 0.031]) {
    camera.position.set(10 + dx, 6, 4); camera.lookAt(0, 1, -20); camera.updateMatrixWorld();
    const fits = fitter.fit({ camera, keyDir: key, single: false });
    for (const f of fits) {
      assert.equal(f.empty, false);
      close(f.span / 0.25, Math.round(f.span / 0.25), 1e-9, 'span multiple of 0.25');
      const texel = f.span / f.mapSize;
      close(f.center.x / texel, Math.round(f.center.x / texel), 1e-6, 'snapped x');
      close(f.center.y / texel, Math.round(f.center.y / texel), 1e-6, 'snapped y');
      close(f.pitch, f.span / f.mapSize, 1e-12);
      assert.ok(f.lightFar >= 220);
      // The receiver point at the slice midpoint on the view axis projects inside [0,1]³.
      const mid = (f.near + f.far) / 2, dir = new T.Vector3();
      camera.getWorldDirection(dir);
      const q = camera.position.clone().addScaledVector(dir, mid).applyMatrix4(f.matrix);
      for (const v of [q.x, q.y, q.z]) assert.ok(v >= 0 && v <= 1, 'inside light frustum ' + v);
    }
    centres.push(fits.map(f => f.center.x));
  }
  // Sub-texel camera motion leaves the snapped C2 centre on the same or the adjacent texel.
  const t2 = fitter.fits[2].span / fitter.fits[2].mapSize;
  assert.ok(Math.abs(centres[0][2] - centres[1][2]) <= t2 + 1e-9);
  assert.equal(quantizeSpan(10.01), 10.25);
  assert.equal(quantizeSpan(10), 10);
  assert.equal(snapTexel(1.07, 128, 1280), 1);
  const smooth = fitter.fit({ camera, keyDir: key, single: true });
  assert.equal(smooth[0].mapSize, CSM_MAP_SMOOTH);
  assert.ok(smooth[1].empty && smooth[2].empty);
});

test('CSM PCSS: bias, Vogel disk, radii, blend weights and reverse-Z helpers', () => {
  // b = clamp((0.35 + 1.25(1 − sat(N·L))) p, 0.0005, 0.025) / (far − near)
  close(pcssBias(1, 0.01, 400), 0.0035 / 400, 1e-15);
  close(pcssBias(0, 0.01, 400), 0.016 / 400, 1e-15);
  close(pcssBias(1, 0.1, 400), 0.025 / 400, 1e-15, 'upper clamp');
  close(pcssBias(1, 0.0001, 400), 0.0005 / 400, 1e-15, 'lower clamp');
  close(pcssBias(-3, 0.01, 400), pcssBias(0, 0.01, 400), 1e-15, 'saturate');
  close(searchRadius(0.05), 0.00465 * 25 / 0.05, 1e-12);
  assert.equal(searchRadius(1), 2);
  assert.equal(searchRadius(0.001), 14);
  close(penumbraRadius(25, 0.05), 0.00465 * 25 / 0.05, 1e-12);
  assert.equal(penumbraRadius(0.01, 0.1), 0.75);
  assert.equal(penumbraRadius(1000, 0.01), 11);
  assert.deepEqual([...PCSS_BLOCKERS], [8, 6, 0]);
  assert.deepEqual([...PCSS_TAPS], [12, 8, 4]);
  const disk = vogelDisk(8);
  assert.deepEqual([disk[0], disk[1]], [0, 0]);
  close(Math.hypot(disk[14], disk[15]), 1, 1e-6);
  for (let i = 0; i < 8; i++) {
    assert.ok(Math.hypot(disk[2 * i], disk[2 * i + 1]) <= 1 + 1e-6);
    for (let j = 0; j < i; j++) assert.ok(Math.hypot(disk[2 * i] - disk[2 * j], disk[2 * i + 1] - disk[2 * j + 1]) > 0.2);
  }
  const plan = planSplits(0.1, 1000), w = new Float32Array(3);
  assert.deepEqual([...cascadeWeights(5, plan, w)], [1, 0, 0]);
  cascadeWeights(9.5, plan, w);
  close(w[0] + w[1], 1, 1e-6); close(w[1], (9.5 - 9.01) / 0.99, 1e-6);
  cascadeWeights(179, plan, w);
  close(w[2], 1 - (179 - 166.6) / 13.4, 1e-5, 'fade to cover after the last split');
  close(reverseZToViewZ(1, 0.1, 1000), 0.1, 1e-9);
  close(reverseZToViewZ(0, 0.1, 1000), 1000, 1e-6);
  assert.match(VISIBLE_REV_WGSL, /textureLoad\(d, xy, 0\) <= z \+ bias/);
  assert.deepEqual([CONTACT_STEPS, CONTACT_STEP_M, CONTACT_RANGE_M], [12, 0.25, 15]);
});

test('CSM C1 cache invalidation, whole-subresource restore and C0/C1/C2 cadence', () => {
  const camera = new T.PerspectiveCamera(50, 1.6, 0.1, 1000);
  camera.position.set(0, 5, 10); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
  const key = new T.Vector3(0.3, 0.9, 0.2).normalize(), fit = new CascadeFitter().fit({ camera, keyDir: key, single: false })[1];
  const cache = new StaticCascadeCache(), input = { fit, keyDir: key.clone(), epoch: 3, cut: false, staticVersion: 1 };
  assert.equal(cache.dirty(input), true, 'empty cache');
  cache.store(input);
  assert.equal(cache.dirty(input), false);
  const axis = new T.Vector3().crossVectors(key, new T.Vector3(0, 1, 0)).normalize();
  assert.equal(cache.dirty({ ...input, keyDir: key.clone().applyAxisAngle(axis, 0.2 * Math.PI / 180) }), false);
  assert.equal(cache.dirty({ ...input, keyDir: key.clone().applyAxisAngle(axis, 0.26 * Math.PI / 180) }), true, 'key drift ≥ 0.25°');
  assert.equal(cache.dirty({ ...input, epoch: 4 }), true);
  assert.equal(cache.dirty({ ...input, cut: true }), true);
  assert.equal(cache.dirty({ ...input, staticVersion: 2 }), true);
  fit.center.x += fit.span / fit.mapSize;
  assert.equal(cache.dirty(input), true, 'snapped transform change');
  fit.center.x -= fit.span / fit.mapSize;
  cache.invalidate();
  assert.equal(cache.dirty(input), true);

  const { maps, cache: copy } = createShadowTextures(false);
  assert.ok(copy && maps.length === 3 && maps.every(m => m.type === T.FloatType && m.compareFunction === null));
  const calls: unknown[][] = [];
  restoreStaticDepth({ copyTextureToTexture: (...a: unknown[]) => { calls.push(a); } } as never, copy!, maps[1]);
  assert.deepEqual(calls, [[copy, maps[1]]]);
  assert.throws(() => restoreStaticDepth({ copyTextureToTexture() {} } as never, copy!, maps[0]), /size mismatch/);
  assert.equal(createShadowTextures(true).maps.length, 1);

  const step: CascadeStep = { draw: false, redrawStatic: false, restore: false, group: 'all' };
  const c2: boolean[] = [];
  for (let s = 0; s < 8; s++) {
    assert.deepEqual({ ...scheduleCascade(0, s, false, false, false, step) }, { draw: true, redrawStatic: false, restore: false, group: 'all' });
    assert.deepEqual({ ...scheduleCascade(1, s, false, s === 2, false, step) }, { draw: true, redrawStatic: s === 2, restore: true, group: 'dynamic' });
    c2.push(scheduleCascade(2, s, false, false, false, step).draw);
  }
  assert.deepEqual(c2, [true, false, false, false, true, false, false, false]);
  assert.equal(scheduleCascade(2, 3, true, false, false, step).draw, true, 'invalidation forces C2');
  assert.equal(scheduleCascade(1, 3, false, false, true, step).group, 'all', 'Smooth single map');
});

// ---------------------------------------------------------------- GTAO

test('XeGTAO: oct bent-normal encoding, arc integrals and first moment', () => {
  const r = rng(7), e = [0, 0], d = [0, 0, 0];
  for (let i = 0; i < 500; i++) {
    const [x, y, z] = randomUnit(r);
    oct01(x, y, z, e);
    assert.ok(e[0] >= 0 && e[0] <= 1 && e[1] >= 0 && e[1] <= 1);
    octDecode01(e[0], e[1], d);
    close(Math.hypot(d[0] - x, d[1] - y, d[2] - z), 0, 1e-6, 'oct round trip');
  }
  assert.deepEqual(oct01(0, 0, 1), [0.5, 0.5]);
  // Unoccluded slice with the normal on the view vector: visibility 1, moment along V.
  close(arc(Math.PI / 2, 0) + arc(-Math.PI / 2, 0), 1, 1e-12);
  const [mv, mo] = arcMoment(-Math.PI / 2, Math.PI / 2, 0);
  close(mv, 2 / 3, 1e-12); close(mo, 0, 1e-12);
  // Closed-form moment against numeric quadrature of cos(θ−n)|sinθ|·(cosθ, sinθ).
  for (let i = 0; i < 50; i++) {
    const n = (r() - 0.5) * 2, h0 = -r() * Math.PI / 2, h1 = r() * Math.PI / 2;
    let qv = 0, qo = 0, qa = 0;
    const N = 20000;
    for (let k = 0; k < N; k++) {
      const th = h0 + (h1 - h0) * (k + 0.5) / N, w = Math.cos(th - n) * Math.abs(Math.sin(th)) * (h1 - h0) / N;
      qv += w * Math.cos(th); qo += w * Math.sin(th); qa += w;
    }
    const [cv, co] = arcMoment(h0, h1, n);
    close(cv, qv, 1e-6, 'M_V'); close(co, qo, 1e-6, 'M_O');
    close(arc(h0, n) + arc(h1, n), qa, 1e-6, 'GTAO arc');
  }
  // Six phases × two slices cover twelve distinct azimuths over π.
  const angles = new Set<number>();
  for (let k = 0; k < 6; k++) for (let s = 0; s < 2; s++) angles.add(Math.round(sliceAngle(s, k) * 1e6));
  assert.equal(angles.size, 12);
  close(stepFraction(3, 1), 1, 1e-12); close(stepFraction(1, 0), 1 / 16, 1e-12);
  assert.equal(screenRadius(0.01, 1.5, 600), GTAO_MAX_PX);
  close(screenRadius(10, 1.5, 600), 0.65 * 1.5 * 300 / 10, 1e-9);
  assert.equal(radiusFade(0.5), 1); assert.equal(radiusFade(0.65), 0);
  close(radiusFade(0.585), 0.5, 1e-9, 'final 20% fade');
  assert.equal(bilateralAccept(10, 10.14, 0.9), true);
  assert.equal(bilateralAccept(10, 10.2, 0.9), false);
  assert.equal(bilateralAccept(1, 1.019, 0.9), true, '2 cm floor');
  assert.equal(bilateralAccept(10, 10, 0.79), false);
  assert.deepEqual([GTAO_WIDTH, GTAO_HEIGHT], [960, 600]);
});

test('XeGTAO multi-bounce diffuse and specular occlusion', () => {
  close(multiBounce(0.5, 0.5), 0.5 / 0.75, 1e-12);
  assert.equal(multiBounce(1, 0.8), 1);
  assert.equal(multiBounce(0.3, 0), 0.3);
  close(multiBounce(0.01, 1), 0.01 / 0.05, 1e-12, '0.05 floor');
  for (let v = 0; v <= 1; v += 0.05) for (let a = 0; a <= 1; a += 0.1) {
    const m = multiBounce(v, a);
    assert.ok(m >= v - 1e-12 && m <= 1);
  }
  assert.equal(specularOcclusion(0.7, 1, 0.5), 1);
  assert.equal(specularOcclusion(0.7, 0, 0.5), 0);
  assert.ok(specularOcclusion(0.2, 0.6, 0.1) < specularOcclusion(0.2, 0.6, 0.9), 'rough lobes see more ambient');
});

// ---------------------------------------------------------------- SH probes

const toArray = (f: (x: number, y: number, z: number) => number[]) => {
  const out = new Float32Array(SH_DIRECTIONS * 3);
  for (let j = 0; j < SH_DIRECTIONS; j++) out.set(f(SH_DIRS[3 * j], SH_DIRS[3 * j + 1], SH_DIRS[3 * j + 2]), 3 * j);
  return out;
};

test('SH: 16 equal-solid-angle Fibonacci directions integrate constant and linear radiance to ≤ 1e-4', t => {
  for (let i = 0; i < SH_DIRECTIONS; i++) {
    close(Math.hypot(SH_DIRS[3 * i], SH_DIRS[3 * i + 1], SH_DIRS[3 * i + 2]), 1, 1e-6);
    close(SH_DIRS[3 * i + 1], 1 - (2 * i + 1) / 16, 1e-7, 'equal-area band');
  }
  close(SH_QUADRATURE[0] * 16, 4 * Math.PI * 0.282095, 1e-9, 'weights 4π/16');
  const r = rng(11), e = [0, 0, 0];
  const constant = projectRadiance(toArray(() => [1, 1, 1]));
  const a = [0.6, 0.5, 0.4], b = [[0.2, -0.3, 0.25], [-0.1, 0.35, 0.05], [0.15, 0.1, -0.3]];
  const linear = projectRadiance(toArray((x, y, z) => a.map((ai, c) => ai + b[c][0] * x + b[c][1] * y + b[c][2] * z)));
  const quadratic = projectRadiance(toArray((x, y) => [1 + 0.3 * x * y, 1, 1]));
  const plain = projectRadiance(toArray((x, y, z) => a.map((ai, c) => ai + b[c][0] * x + b[c][1] * y + b[c][2] * z)),
    undefined, Float32Array.from(SH_QUADRATURE));
  let errC = 0, errL = 0, errPlain = 0, errQ = 0;
  for (let i = 0; i < 400; i++) {
    const n = randomUnit(r);
    for (const s of [1, -1]) {
      const [x, y, z] = n.map(v => v * s);
      shIrradiance(constant, x, y, z, e);
      errC = Math.max(errC, ...e.map(v => Math.abs(v - Math.PI)));
      shIrradiance(linear, x, y, z, e);
      const want = a.map((ai, c) => Math.PI * ai + 2 * Math.PI / 3 * (b[c][0] * x + b[c][1] * y + b[c][2] * z));
      errL = Math.max(errL, ...e.map((v, c) => Math.abs(v - want[c])));
      shIrradiance(plain, x, y, z, e);
      errPlain = Math.max(errPlain, ...e.map((v, c) => Math.abs(v - want[c])));
      shIrradiance(quadratic, x, y, z, e);
      // E of x·y is (π/4)·x·y after the L2 cosine kernel.
      errQ = Math.max(errQ, Math.abs(e[0] - (Math.PI + 0.3 * Math.PI / 4 * x * y)));
    }
  }
  t.diagnostic(`irradiance error constant ${errC.toExponential(2)}, linear ${errL.toExponential(2)} (plain 4π/16 sum ${errPlain.toExponential(2)}), quadratic ${errQ.toExponential(2)}`);
  assert.ok(errC <= 1e-4 && errL <= 1e-4 && errQ <= 1e-4);
  // Closed-form initialiser equals the projected field.
  const vert = shFromVertical([0.5, 0.4, 0.3], [0.2, -0.1, 0.05]);
  const proj = projectRadiance(toArray((_x, y) => [0.5 + 0.2 * y, 0.4 - 0.1 * y, 0.3 + 0.05 * y]));
  for (let k = 0; k < 27; k++) close(vert[k], proj[k], 1e-4, 'analytic coefficient ' + k);
});

test('SH: −N cosine convolution sees ground bounce, negatives clamp to zero', () => {
  // Bright ground, dark sky: transmission direction −N (down) receives more.
  const c = projectRadiance(toArray((_x, y) => { const v = y < 0 ? 1 : 0.1; return [v, v, v]; }));
  const up = shIrradiance(c, 0, 1, 0), down = shIrradiance(c, 0, -1, 0);
  assert.ok(down[0] > 3 * up[0], `down ${down[0]} up ${up[0]}`);
  const negative = shFromVertical([0.1, 0.1, 0.1], [1, 1, 1]);
  assert.deepEqual(shIrradiance(negative, 0, -1, 0), [0, 0, 0]);
});

test('SH atlas: 32 × 8 × 238 slabs along Z, LightProbeGridNode lane order and duplicated guards', () => {
  const data = new Uint16Array(SH_NX * SH_NY * SH_ATLAS_DEPTH * 4);
  assert.equal(atlasIndex(SH_NX - 1, SH_NY - 1, SH_ATLAS_DEPTH - 1) + 4, data.length);
  assert.equal(data.byteLength, SH_ATLAS_BYTES);
  const coef = Float32Array.from({ length: 27 }, (_, i) => (i + 1) / 8);
  for (const z of [0, 5, SH_NZ - 1]) packProbe(data, 3, 2, z, coef);
  for (const z of [0, 5, SH_NZ - 1]) {
    const back = unpackProbe(data, 3, 2, z);
    for (let i = 0; i < 27; i++) close(back[i], coef[i], 2e-3 * coef[i]);
  }
  const lane = (z: number, t: number, l: number) => T.DataUtils.fromHalfFloat(data[atlasIndex(3, 2, t * SH_SLAB_DEPTH + z) + l]);
  for (let t = 0; t < 7; t++) for (let l = 0; l < 4; l++) {
    assert.equal(lane(0, t, l), lane(1, t, l), 'front guard duplicates z = 0');
    assert.equal(lane(SH_NZ + 1, t, l), lane(SH_NZ, t, l), 'back guard duplicates z = 31');
  }
  // Three's unpack: c1 = (s0.w, s1.x, s1.y), c8 = s6.xyz, s6.w = 0.
  assert.equal(lane(1 + 0, 0, 3), T.DataUtils.fromHalfFloat(T.DataUtils.toHalfFloat(coef[3])));
  assert.equal(lane(1, 1, 0), T.DataUtils.fromHalfFloat(T.DataUtils.toHalfFloat(coef[4])));
  assert.equal(lane(1, 6, 3), 0);
  const mid = new Uint16Array(data.length);
  packProbe(mid, 3, 2, 5, coef);
  for (let t = 0; t < 7; t++) assert.equal(mid[atlasIndex(3, 2, t * SH_SLAB_DEPTH)], 0, 'interior cells leave guards alone');
});

test('SH volume: grid placement, budgeted round-robin, 0.25 s blend and validity refresh', () => {
  const min = gridMin({ originX: 100, originZ: -50, minGround: 3 });
  assert.deepEqual(min.toArray(), [-28, 2, -178]);
  assert.equal(supportWeight(min, new T.Vector3(100, 10, -50)), 1);
  assert.equal(supportWeight(min, new T.Vector3(-28 + 4 - 8, 10, -50)), 0, 'one cell beyond support');
  close(supportWeight(min, new T.Vector3(-28 + 4 - 4, 10, -50)), 0.5, 1e-9);

  const light: ProbeLight = {
    zenith: new T.Color(0.3, 0.45, 0.8), horizon: new T.Color(0.6, 0.65, 0.7), keyRadiance: new T.Color(3, 2.9, 2.6),
    keyDir: new T.Vector3(0.3, 0.9, 0.1).normalize(), leafAlbedo: new T.Color(0.12, 0.2, 0.06),
    earthAlbedo: new T.Color(0.2, 0.15, 0.1), wet: 0.3,
  };
  const sites = (p: T.Vector3, out: ProbeSite) => { out.h = p.y - 2; out.cover = 0.8; out.vis = 0.5; };
  const frame = { originX: 0, originZ: 0, minGround: 0 };
  const vol = new ShVolumeCPU(1024);
  assert.equal(vol.texture.image.depth, 238);
  assert.equal(vol.update(frame, light, sites, 1, 0, 0), 1024);
  assert.equal(vol.cursor, 1024);
  assert.equal(vol.valid.reduce((s, v) => s + v, 0), 1024);
  for (let f = 1; f < 8; f++) vol.update(frame, light, sites, 1, 0, f / 60);
  assert.equal(vol.valid.reduce((s, v) => s + v, 0), SH_PROBES);
  // Change the light. Cell 0 was refreshed at t = 0; refreshing it at 0.2 s moves 0.2 / 0.25 of the way.
  const before = vol.coeffs[0];
  const brighter = { ...light, keyRadiance: new T.Color(6, 5.8, 5.2) };
  const target = new ShVolumeCPU(1024);
  target.update(frame, brighter, sites, 1, 0, 0);
  const goal = target.coeffs[0];
  assert.ok(Math.abs(goal - before) > 1e-3);
  vol.update(frame, brighter, sites, 1, 0, 0.2);
  close((vol.coeffs[0] - before) / (goal - before), 0.8, 1e-5, 'blend toward target');
  // Epoch change re-initialises analytically and drops validity.
  vol.update(frame, light, sites, 2, 0, 1);
  assert.equal(vol.valid.reduce((s, v) => s + v, 0), 1024);
  vol.update(frame, light, sites, 2, 1, 1.1);
  assert.equal(vol.valid.reduce((s, v) => s + v, 0), 1024, 'regime change refreshes validity');
});

// ---------------------------------------------------------------- froxels

test('Froxels: exponential slices, dawn envelope and the E2 extinction formula', () => {
  const nz = FROXEL_HIGH[2];
  close(sliceDepth(0, nz), 0.4, 1e-12);
  close(sliceDepth(nz, nz), 180, 1e-9);
  const ratio = sliceDepth(1, nz) / sliceDepth(0, nz);
  for (let k = 1; k < nz; k++) close(sliceDepth(k + 1, nz) / sliceDepth(k, nz), ratio, 1e-12, 'geometric spacing');
  for (const z of [0.4, 1, 15, 99, 180]) close(sliceDepth(sliceIndex(z, nz), nz), z, 1e-9, 'inverse');
  assert.equal(dawnEnvelope(6.5), 1);
  assert.equal(dawnEnvelope(5.5), 0); assert.equal(dawnEnvelope(7.5), 0); assert.equal(dawnEnvelope(12), 0);
  close(dawnEnvelope(6), 0.5, 1e-12); close(dawnEnvelope(7), 0.5, 1e-12);
  close(extinction({ y: 0.32, h: 0, valley: 1, dawn: 1, humidity: 0.5, rain: 0 }), 0.0025 * (0.55 + 1.6 * 2.5), 1e-15);
  close(extinction({ y: 70.32, h: 5, valley: 0.5, dawn: 0, humidity: 1, rain: 1 }),
    0.0025 * 1.5 * (0.55 * Math.exp(-1) + 1.6 * 0.5 * Math.exp(-1)) + 0.008, 1e-15);
  close(sigmaT(0.01, 0.5, 30, true), 0.01, 1e-15);
  assert.equal(sigmaT(0.01, 0.5, 10, true), 0, 'focal clearance inside 15 m');
  close(sigmaT(0.01, 1, 10, false), 0.0125, 1e-15, 'non-close views omit clearance');
});

test('Froxels: normalised dual HG phase and energy-conserving integration with analytic tail', () => {
  const integrate = (f: (mu: number) => number) => {
    const N = 400_000;
    let s = 0;
    for (let i = 0; i < N; i++) s += f(-1 + 2 * (i + 0.5) / N);
    return 2 * Math.PI * s * 2 / N;
  };
  close(integrate(mu => hg(0.62, mu)), 1, 1e-4);
  close(integrate(mu => hg(0.85, mu)), 1, 1e-4);
  close(integrate(dualPhase), 1, 1e-4);
  assert.ok(dualPhase(1) > dualPhase(0), 'forward scatter');
  const sigma = 0.004, src = 0.002;
  for (const nz of [48, 24]) for (const rayLen of [1, 1.3]) {
    const col = integrateColumn(new Float64Array(nz).fill(sigma), new Float64Array(nz).fill(src), nz, rayLen);
    const Tr = Math.exp(-sigma * (180 - 0.4) * rayLen);
    close(col.T[nz - 1], Tr, 1e-12, 'transmittance independent of slicing');
    close(col.S[nz - 1], src / sigma * (1 - Tr), 1e-12, 'in-scatter closed form');
  }
  const a = analyticTail(0.2, 0.7, 0.003, 0.001, 0);
  assert.deepEqual([a.S, a.T], [0.2, 0.7]);
  const ab = analyticTail(0.2, 0.7, 0.003, 0.001, 300), split = analyticTail(...(() => {
    const h = analyticTail(0.2, 0.7, 0.003, 0.001, 120); return [h.S, h.T] as const;
  })(), 0.003, 0.001, 180);
  close(ab.S, split.S, 1e-12); close(ab.T, split.T, 1e-12);
  assert.equal(temporalWeight({ reset: false, cut: false, flash: false, outside: false, densityJump: 0.1, speed: 0 }), 0.08);
  assert.equal(temporalWeight({ reset: false, cut: false, flash: false, outside: false, densityJump: 0.1, speed: 3 }) >= 0.25, true);
  for (const k of ['reset', 'cut', 'flash', 'outside'] as const)
    assert.equal(temporalWeight({ reset: false, cut: false, flash: false, outside: false, densityJump: 0, speed: 0, [k]: true }), 1);
  assert.equal(temporalWeight({ reset: false, cut: false, flash: false, outside: false, densityJump: 0.6, speed: 0 }), 1);
  const jitter = new Set(Array.from({ length: 16 }, (_, i) => sliceJitter(i)));
  assert.equal(jitter.size, 16);
  for (const j of jitter) assert.ok(j > 0 && j < 1);
});

test('Cloud sheet: seamless 2,880 m tile, wind advection, grazing clamp and night zeroing', () => {
  const a = cloudSheet(48), b = cloudSheet(48);
  assert.deepEqual(a, b, 'deterministic');
  let seam = 0, inner = 0;
  for (let j = 0; j < 256; j++) {
    seam = Math.max(seam, Math.abs(a[j * 256] - a[j * 256 + 255]), Math.abs(a[j] - a[255 * 256 + j]));
    inner = Math.max(inner, Math.abs(a[j * 256 + 100] - a[j * 256 + 101]));
  }
  assert.ok(seam <= inner + 2, `seam ${seam} interior ${inner}`);
  assert.equal(cloudTransmittance(1, 1, 0), 1, 'zero at night');
  close(cloudTransmittance(1, 1, 1), 0.3, 1e-12, 'up to 0.70 reduction');
  assert.equal(cloudTransmittance(0.2, 0, 1), 1);
  assert.deepEqual([cloudSpeed(0), cloudSpeed(1)], [5, 10]);
  const overhead = cloudProject(10, 2, -4, new T.Vector3(0, 1, 0));
  assert.deepEqual(overhead.toArray(), [10, -4]);
  const graze = cloudProject(0, 0, 0, new T.Vector3(1, 0.001, 0).normalize());
  close(graze.length(), 4000, 1e-6, 'clamped grazing projection');
  const sheet = new CloudSheet(48);
  sheet.update(2, new T.Vector2(3, 4), 1, 0.5, 1, new T.Vector3(0, 1, 0));
  close(sheet.offset.value.x, 0.6 * 20, 1e-9); close(sheet.offset.value.y, 0.8 * 20, 1e-9);
  assert.equal(CLOUD_EXTENT, 12 * 240); assert.equal(CLOUD_EXTENT, 32 * 90);
});

// ---------------------------------------------------------------- WGSL

// Generate real r186 WGSL in Node without a GPU: a renderer instance whose
// feature queries are stubbed so WGSLNodeBuilder can run. Vendor source is untouched.
function stubRenderer() {
  const canvas = { style: {}, width: 1, height: 1, addEventListener() {}, removeEventListener() {} };
  const r = new T.WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement }) as unknown as {
    hasFeature(): boolean; hasCompatibility(): boolean; _initialized: boolean;
    backend: { utils: { getTextureSampleData(): object }; createNodeBuilder(o: unknown, r: unknown): Builder };
  };
  r.hasFeature = () => false; r.hasCompatibility = () => false; r._initialized = true;
  r.backend.utils.getTextureSampleData = () => ({ samples: 1, primarySamples: 1, isMSAA: false });
  return r;
}
interface Builder {
  scene: T.Scene; camera: T.Camera; material: T.Material; compute: unknown;
  build(): void; vertexShader: string; fragmentShader: string; computeShader: string;
}
function fragment(material: T.NodeMaterial) {
  const r = stubRenderer(), b = r.backend.createNodeBuilder(new T.Mesh(new T.BoxGeometry(), material), r);
  b.scene = new T.Scene(); b.camera = new T.PerspectiveCamera(); b.material = material;
  b.build();
  return [b.vertexShader, b.fragmentShader];
}
function computeShader(node: T.ComputeNode) {
  const r = stubRenderer(), b = r.backend.createNodeBuilder(null, r);
  b.compute = node; b.build();
  return b.computeShader;
}
const count = (code: string) => ({
  samplers: (code.match(/:\s*sampler(?:_comparison)?\s*;/g) ?? []).length,
  sampled: (code.match(/:\s*texture_(?:depth_|cube|2d|3d)/g) ?? []).length,
  storage: (code.match(/:\s*texture_storage_/g) ?? []).length,
});

test('E2 TSL nodes compile to WGSL within six samplers and sixteen sampled textures per stage', t => {
  const keyDir = uniform(new T.Vector3(0.3, 0.9, 0.2).normalize());
  const cascades = new CascadeUniforms(), high = createShadowTextures(false), low = createShadowTextures(true);
  const depth = new T.DepthTexture(1920, 1200, T.FloatType);
  const normals = new T.Texture(); normals.type = T.HalfFloatType;
  normals.minFilter = normals.magFilter = T.NearestFilter;
  const gtao = new GtaoCompute({ depth, normals });
  const sites = { ground: () => float(0), cover: () => float(0.6), visibility: () => float(1), valley: () => float(1) };
  const sh = new ShVolumeGPU(sites), shLow = new ShVolumeGPU(sites, 512);
  const cloud = new CloudSheet(48);
  const fog = new FroxelFog({ ...sites, cloud: p => cloud.transmittance(p) }), fogLow = new FroxelFog({ ...sites, cloud: () => float(1) }, true);
  const sky = (d: T.Node<'vec3'>) => vec3(d.y.mul(0.5).add(0.5));
  const contact = (p: T.Node<'vec3'>) => contactTrace({ depth, viewProjection: gtao.uniforms.viewProjection,
    cameraPosition: gtao.uniforms.cameraPosition, near: float(0.1), far: float(1000), size: uniform(new T.Vector2(1920, 1200)) }, p, normalWorld, keyDir);

  const variants: [string, T.Node<'vec3'>][] = [];
  {
    const vis = keyVisibilityNode(high.maps, cascades, keyDir, false, p => cloud.transmittance(p));
    const irr = irradianceEvaluator(sh.atlas, sh.uniforms.min, sky), p = positionWorld, n = normalWorld;
    const ao = occlusionNode(gtao, n, float(1)), air = airEvaluator(fog)(p);
    variants.push(['high actor-like', irr(p, n).add(irr(p, n.negate())).add(irr(p, vec3(0, 1, 0)))
      .mul(ao.b).add(vec3(vis(p, n).mul(ao.a).mul(contact(p)))).mul(air.a.oneMinus()).add(air.rgb)]);
  }
  {
    const vis = keyVisibilityNode(low.maps, cascades, keyDir, true, () => float(1));
    const irr = irradianceEvaluator(shLow.atlas, shLow.uniforms.min, sky), p = positionWorld, n = normalWorld;
    const ao = occlusionNode(null, n, float(0)), air = airEvaluator(fogLow)(p);
    variants.push(['smooth', irr(p, n).mul(ao.b).add(vec3(vis(p, n))).add(air.rgb)]);
  }
  for (const [name, node] of variants) {
    const m = new T.MeshBasicNodeMaterial();
    m.colorNode = node;
    for (const [stage, code] of fragment(m).map((c, i) => [i ? 'fragment' : 'vertex', c] as const)) {
      const c = count(code);
      t.diagnostic(`${name} ${stage}: ${c.samplers} samplers, ${c.sampled} sampled textures`);
      assert.ok(c.samplers <= 6 && c.sampled <= 16, name + ' ' + stage);
      assert.doesNotMatch(code, /textureSampleCompare|sampler_comparison/, 'raw depth PCF only');
    }
  }
  const kernels: [string, T.ComputeNode, number[]][] = [
    ['gtao horizon', gtao.horizon, [8, 8, 1]], ['gtao denoise', gtao.denoise, [8, 8, 1]],
    ['sh init', sh.init, [64, 1, 1]], ['sh gather', sh.gather, [64, 1, 1]], ['sh scatter', sh.scatter, [64, 1, 1]],
    ['fog inject', fog.inject[0], [4, 4, 4]], ['fog inject b', fog.inject[1], [4, 4, 4]],
    ['fog integrate', fog.integrate[0], [8, 8, 1]], ['fog smooth inject', fogLow.inject[1], [4, 4, 4]],
  ];
  for (const [name, node, size] of kernels) {
    const code = computeShader(node), c = count(code);
    t.diagnostic(`${name}: ${c.samplers} samplers, ${c.sampled} sampled, ${c.storage} storage textures`);
    assert.ok(c.samplers <= 6 && c.sampled <= 16 && c.storage <= 4, name);
    assert.match(code, new RegExp(`@workgroup_size\\( ${size.join(', ')} \\)`), name + ' workgroup');
  }
  const pcss = fragment(Object.assign(new T.MeshBasicNodeMaterial(), {
    colorNode: vec3(keyVisibilityNode(high.maps, cascades, keyDir, false, () => float(1))(positionWorld, normalWorld)),
  }))[1];
  assert.equal(count(pcss).samplers, 0, 'PCSS adds zero sampler bindings');
  assert.equal((pcss.match(/texture_depth_2d/g) ?? []).length, 3, 'three raw cascade depth bindings');
});
