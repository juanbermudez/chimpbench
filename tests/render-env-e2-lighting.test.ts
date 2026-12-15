import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import * as T from 'three/webgpu';
import { float, normalWorld, positionWorld, uniform, vec3 } from 'three/tsl';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import {
  CSM_CACHE_HIGH, CSM_MAPS_HIGH, CSM_MAP_SMOOTH, CSM_POOL_HIGH, CSM_POOL_SMOOTH, CONTACT_RANGE_M, CONTACT_STEPS,
  CONTACT_STEP_M, CSM_DEPTH_PAD, CSM_LIGHT_MARGIN, CascadeFitter, CascadeUniforms, PCSS_BLOCKERS, PCSS_TAPS, StaticCascadeCache, VISIBLE_REV_WGSL,
  cascadeWeights, contactTrace, copyTransform, coversSlice, createShadowTextures, createTransform, csmCustomSplits, keyVisibilityNode, pcssBias, penumbraRadius,
  planSplits, quantizeSpan, restoreStaticDepth, reverseZToViewZ, scheduleCascade, searchRadius, shadowBytes,
  snapTexel, validateAgainstStock, vogelDisk, type CascadeStep,
} from '../src/render/webgpu/shadows-csm';
import {
  GTAO_HEIGHT, GTAO_MAX_PX, GTAO_WIDTH, GUIDE_Z_MAX, GUIDE_Z_MIN, GtaoCompute, arc, arcMoment, bilateralAccept,
  decodeGuideZ, encodeGuideZ, gtaoBytes, multiBounce,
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
  const live = (a: number[], q = p) => a.slice(0, q.active);
  assert.deepEqual(p.near, [0.1, 10, 46]);
  assert.deepEqual(p.far, [10, 46, 180]);
  assert.deepEqual(p.breaks, [10 / 180, 46 / 180, 1]);
  close(p.fitNear[1], 10 - 0.1 * 9.9, 1e-12, 'C1 overlap');
  close(p.fitNear[2], 46 - 0.1 * 36, 1e-12, 'C2 overlap');
  assert.equal(p.fitNear[0], 0.1);
  const short = planSplits(0.1, 30);
  assert.equal(short.active, 2);
  assert.deepEqual(live(short.breaks, short), [10 / 30, 1]);
  assert.deepEqual(live(short.far, short), [10, 30]);
  assert.deepEqual(short.breaks, [10 / 30, 1, 1], 'fixed-length arrays pad past active');
  const tiny = planSplits(0.1, 8);
  assert.equal(tiny.active, 1);
  assert.deepEqual(live(tiny.breaks, tiny), [1]);
  const reused = planSplits(0.1, 1000, false, 180, tiny);
  assert.equal(reused, tiny, 'split plan arrays are reused');
  assert.deepEqual(reused.far, [10, 46, 180]);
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
  const key = new T.Vector3(0.3, 0.9, 0.2).normalize(), fitter = new CascadeFitter();
  const fit = fitter.fit({ camera, keyDir: key, single: false })[1];
  const cache = new StaticCascadeCache(), input = { fit, keyDir: key.clone(), epoch: 3, cut: false, staticVersion: 1 };
  assert.equal(cache.dirty(input), true, 'empty cache');
  cache.store(input);
  assert.equal(cache.dirty(input), false);
  assert.notEqual(cache.rendered.matrix, fit.matrix, 'rendered owns an immutable copy, not an alias');
  assert.deepEqual(cache.rendered.matrix.elements, fit.matrix.elements);
  assert.ok(coversSlice(cache.rendered, fit.corners));
  assert.equal(cache.dirty({ ...input, epoch: 4 }), true);
  assert.equal(cache.dirty({ ...input, cut: true }), true);
  assert.equal(cache.dirty({ ...input, staticVersion: 2 }), true);
  const stored = cache.rendered.matrix.clone();
  const refit = (pos: T.Vector3, k: T.Vector3) => {
    camera.position.copy(pos); camera.updateMatrixWorld(); fitter.fit({ camera, keyDir: k, single: false });
    return { ...input, keyDir: k };
  };

  // Axial +Z motion moves the slice along the light's depth axis too: the cache
  // must either still cover the slice with its own transform or redraw.
  const base = camera.position.clone();
  const axial = refit(base.clone().add(new T.Vector3(0, 0, 1)), key);
  assert.equal(cache.dirty(axial), false, '1 m axial move stays inside the rendered transform');
  assert.ok(!fit.matrix.equals(stored), 'the fresh fit moved');
  assert.ok(cache.rendered.matrix.equals(stored), 'receivers and dynamic casters keep the rendered transform');
  assert.equal(cache.dirty(refit(base.clone().add(new T.Vector3(0, 0, 20)), key)), true, '20 m axial move leaves coverage');
  // Rendered depth must hold every corner: shrinking the stored far plane by the pad breaks coverage.
  refit(base, key);
  const shallow = copyTransform(cache.rendered, createTransform(1)), half = shallow.span / 2;
  shallow.lightFar = CSM_LIGHT_MARGIN + CSM_DEPTH_PAD + 1;
  shallow.projection.makeOrthographic(-half, half, half, -half, 0, shallow.lightFar, T.WebGPUCoordinateSystem, true);
  shallow.matrix.set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1).multiply(shallow.projection).multiply(shallow.view);
  assert.equal(coversSlice(shallow, fit.corners), false, 'depth range is part of the match');

  // A refitted sub-threshold key rotation changes the fit but not the rendered transform.
  const axis = new T.Vector3().crossVectors(key, new T.Vector3(0, 1, 0)).normalize();
  const turned = refit(base, key.clone().applyAxisAngle(axis, 0.2 * Math.PI / 180));
  assert.ok(!fit.matrix.equals(stored), 'refit follows the 0.2° key');
  assert.equal(cache.dirty(turned), false, '0.2° refit stays cached');
  assert.ok(cache.rendered.matrix.equals(stored));
  assert.equal(cache.dirty(refit(base, key.clone().applyAxisAngle(axis, 0.26 * Math.PI / 180))), true, 'key drift ≥ 0.25°');
  refit(base, key);
  assert.equal(cache.dirty(input), false);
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

test('XeGTAO open-slice normaliser: arc(n − π/2) + arc(n + π/2) = cos n + n sin n', () => {
  for (let n = -Math.PI / 2; n <= Math.PI / 2 + 1e-9; n += Math.PI / 64)
    close(arc(n - Math.PI / 2, n) + arc(n + Math.PI / 2, n), Math.cos(n) + n * Math.sin(n), 1e-12, 'n ' + n.toFixed(3));
  // A constant ÷2 is only right at n = 0; tilted slices need the analytic open value.
  assert.ok(Math.cos(0.6) + 0.6 * Math.sin(0.6) > 1.1);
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
  let errC = 0, errL = 0, errPlain = 0, errQ = 0, maxL = 0;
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
      maxL = Math.max(maxL, ...want.map(Math.abs));
      shIrradiance(quadratic, x, y, z, e);
      // E of x·y is (π/4)·x·y after the L2 cosine kernel.
      errQ = Math.max(errQ, Math.abs(e[0] - (Math.PI + 0.3 * Math.PI / 4 * x * y)));
    }
  }
  t.diagnostic(`max absolute irradiance error: constant ${errC.toExponential(2)}, linear ${errL.toExponential(2)} (plain 4π/16 sum ${errPlain.toExponential(2)} absolute, ${(errPlain / maxL * 100).toFixed(1)}% of max |E|), quadratic ${errQ.toExponential(2)}`);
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
/** Every textureLoad on a texture_3d binding must pass vec3<i32> coordinates. Returns the number checked. */
function check3dLoads(code: string, name: string): number {
  const vols = [...code.matchAll(/var (\w+) : texture_3d</g)].map(m => m[1]);
  let n = 0;
  for (const v of vols) for (const m of code.matchAll(new RegExp(`textureLoad\\( ${v}, (\\w+<\\w+>)`, 'g'))) {
    assert.equal(m[1], 'vec3<i32>', `${name}: ${v} textureLoad coordinate`); n++;
  }
  return n;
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
  const gtao = new GtaoCompute({ depth, normals, normalEncoding: 'oct' });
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
    // Contact visibility already lives in ao.a: keyVisibility × ao.a applies it once, no second trace.
    variants.push(['high actor-like', irr(p, n).add(irr(p, n.negate())).add(irr(p, vec3(0, 1, 0)))
      .mul(ao.b).add(vec3(vis(p, n).mul(ao.a))).mul(air.a.oneMinus()).add(air.rgb)]);
  }
  {
    const vis = keyVisibilityNode(low.maps, cascades, keyDir, true, () => float(1));
    const irr = irradianceEvaluator(shLow.atlas, shLow.uniforms.min, sky), p = positionWorld, n = normalWorld;
    const ao = occlusionNode(null, n, float(0)), air = airEvaluator(fogLow)(p);
    variants.push(['smooth', irr(p, n).mul(ao.b).add(vec3(vis(p, n).mul(ao.a))).mul(air.a.oneMinus()).add(air.rgb)]);
  }
  {
    // The contact trace compiles on its own (it feeds ao.a upstream, never the bridge expression).
    variants.push(['contact trace', vec3(contact(positionWorld))]);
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
  // Both fog parities and both tiers read the 3D volumes with three coordinates.
  let loads3d = 0;
  for (const [tier, f] of [['high', fog], ['smooth', fogLow]] as const) {
    for (const i of [0, 1]) {
      loads3d += check3dLoads(computeShader(f.inject[i]), `${tier} inject ${i}`);
      const n = check3dLoads(computeShader(f.integrate[i]), `${tier} integrate ${i}`);
      assert.ok(n >= 1, `${tier} integrate ${i} loads its history volume`); loads3d += n;
    }
    const air = fragment(Object.assign(new T.MeshBasicNodeMaterial(), { colorNode: airEvaluator(f)(positionWorld).rgb }))[1];
    const n = check3dLoads(air, `${tier} air`);
    assert.equal(n, 8, `${tier} air tap reads eight 3D texels`); loads3d += n;
  }
  t.diagnostic(`fog texture_3d loads checked: ${loads3d}, all vec3<i32>`);
  const pcss = fragment(Object.assign(new T.MeshBasicNodeMaterial(), {
    colorNode: vec3(keyVisibilityNode(high.maps, cascades, keyDir, false, () => float(1))(positionWorld, normalWorld)),
  }))[1];
  assert.equal(count(pcss).samplers, 0, 'PCSS adds zero sampler bindings');
  assert.equal((pcss.match(/texture_depth_2d/g) ?? []).length, 3, 'three raw cascade depth bindings');
});

// ---------------------------------------------------------------- remediation regressions

test('GTAO guide depth codec: 16-bit log view Z, 0 = sky, ≤ 2e-4 relative error', () => {
  // The guide kernel writes (0, 0) for sky; the encoder never emits code 0 for geometry.
  assert.equal(decodeGuideZ(0, 0), 0, 'sky');
  assert.ok(encodeGuideZ(1e-6).some(v => v > 0), 'nearer than GUIDE_Z_MIN still decodes as geometry');
  let worst = 0;
  for (let z = GUIDE_Z_MIN; z <= GUIDE_Z_MAX; z *= 1.013) {
    const [r, g] = encodeGuideZ(z);
    // Round-trip through an 8-bit UNORM channel pair as stored in g.raw.
    const back = decodeGuideZ(Math.round(r * 255) / 255, Math.round(g * 255) / 255);
    assert.ok(back > 0, 'geometry never decodes as sky');
    worst = Math.max(worst, Math.abs(back - z) / z);
  }
  assert.ok(worst < 2e-4, `relative error ${worst}`);
  // The rejection threshold max(0.02, 0.015 z) is ≥ 75× the codec error at every depth.
  assert.ok(0.015 / worst > 75);
});

test('SH GPU volume: per-batch clocks snap on first visit, then clamp((now − last)/0.25, 0, 1)', () => {
  const sites = { ground: () => float(0), cover: () => float(0.6), visibility: () => float(1), valley: () => float(1) };
  const high = new ShVolumeGPU(sites), low = new ShVolumeGPU(sites, 512);
  assert.deepEqual([high.visits.length, low.visits.length], [8, 16]);
  assert.throws(() => new ShVolumeGPU(sites, 1000));
  const alphas: number[] = [], dispatched: unknown[] = [];
  const renderer = { compute(n: unknown) { dispatched.push(n); alphas.push(high.uniforms.params.value.z); return undefined; } };
  const frame = { originX: 0, originZ: 0, minGround: 0 };
  const light: ProbeLight = { zenith: new T.Color(0.3, 0.4, 0.6), horizon: new T.Color(0.5, 0.5, 0.5), keyRadiance: new T.Color(3, 3, 3),
    keyDir: new T.Vector3(0, 1, 0), leafAlbedo: new T.Color(0.1, 0.2, 0.05), earthAlbedo: new T.Color(0.2, 0.15, 0.1), wet: 0 };
  const run = (now: number, epoch = 1, regime = 0) => { alphas.length = 0; high.update(renderer, frame, light, epoch, regime, now); return alphas.at(-1)!; };
  // 60 Hz: the first visit of each batch snaps; 8 frames later batch 0 is 0.1333 s old.
  for (let f = 0; f < 8; f++) assert.equal(run(f / 60), 1, `batch ${f} first visit`);
  close(run(8 / 60), (8 / 60) / 0.25, 1e-12, 'batch 0 second visit');
  // Astra's scenario: an epoch change mid-loop clears every clock. Batch 4 snaps, then batch 0 blends by its own age.
  for (let f = 9; f < 12; f++) run(f / 60);
  assert.equal(high.cursor, 4 * 1024);
  const restart = run(1, 2);
  assert.equal(restart, 1, 'epoch change: init + snap');
  assert.equal(high.cursor, 1024, 'cursor reset to batch 0 then advanced');
  for (let b = 1; b < 4; b++) run(1 + b * 0.025, 2);
  assert.equal(run(1.1, 2), 1, 'batch 4 first visit after reset snaps');
  for (let b = 5; b < 8; b++) run(1.1 + (b - 4) * 0.0125, 2);
  close(run(1.1375, 2), 0.1375 / 0.25, 1e-12, 'batch 0 blends by (now − last)/0.25 = 0.55');
  assert.equal(run(5, 2, 1), 1, 'regime change snaps');
  // A frame-rate change does not change the blend: age, not dt, drives alpha.
  high.visits.fill(-Infinity); high.cursor = 0;
  run(10, 2, 1); for (let b = 1; b < 8; b++) run(10 + b * 0.5, 2, 1);
  assert.equal(run(14, 2, 1), 1, 'stale batches clamp to 1');
  assert.ok(dispatched.includes(high.init) && dispatched.length > 0);
  // The clock advances only after the dispatch is accepted.
  const before = high.visits[high.cursor / 1024], cursor = high.cursor;
  assert.throws(() => high.update({ compute(n: unknown) { if (n !== high.init) throw Error('lost device'); return undefined; } }, frame, light, 2, 1, 20));
  assert.equal(high.visits[cursor / 1024], before);
  assert.equal(high.cursor, cursor);
});

test('Fog temporal weight: cuts and flash edges force 1; inject treats NEAR/FAR misses as outside before clamping', () => {
  const sites = { ground: () => float(0), cover: () => float(0.6), visibility: () => float(1), valley: () => float(1) };
  const fog = new FroxelFog({ ...sites, cloud: () => float(1) });
  const camera = new T.PerspectiveCamera(50, 1.6, 0.1, 1000); camera.updateMatrixWorld();
  const black = new T.Color(0, 0, 0), flash = new T.Color(4, 4, 5);
  const frame = (o: { cut?: boolean; flash?: T.Color; reset?: boolean } = {}) => ({
    camera, previousViewProjection: new T.Matrix4(), serial: 0, elapsed: 0, hourEAT: 12, humidity: 0.5, rain: 0, wind: 0,
    windDir: new T.Vector2(1, 0), keyDir: new T.Vector3(0, 1, 0), keyRadiance: black, ambient: black, moonDir: new T.Vector3(0, 1, 0),
    moonRadiance: black, flash: o.flash ?? black, clearance: true, reset: o.reset ?? false, cut: o.cut ?? false, speed: 0,
  });
  const weight = (o?: Parameters<typeof frame>[0]) => { fog.update(frame(o)); return fog.uniforms.frame.value.y; };
  assert.equal(weight(), 0.08, 'stable');
  assert.equal(weight({ cut: true }), 1, 'camera cut');
  assert.equal(weight(), 0.08);
  assert.equal(weight({ flash }), 1, 'flash onset');
  assert.equal(weight({ flash }), 1, 'while lit');
  assert.equal(weight(), 1, 'flash end frame');
  assert.equal(weight(), 0.08, 'settled');
  assert.equal(weight({ reset: true }), 1);
  // The bounds test reads raw clip.w; the clamp feeds only the slice coordinate.
  const code = computeShader(fog.inject[0]);
  const w = code.match(/\( (\w+)\.w < 0\.4 \)/);
  assert.ok(w, 'raw clip.w compared with FROXEL_NEAR');
  assert.match(code, new RegExp(`\\( ${w![1]}\\.w > 180\\.0 \\)`), 'raw clip.w compared with FROXEL_FAR');
  assert.match(code, new RegExp(`clamp\\( ${w![1]}\\.w, 0\\.4, 180\\.0 \\)`), 'clamped only for the slice coordinate');
});

// ---------------------------------------------------------------- opt-in Chrome WebGPU

// Real Chrome WebGPU: every E2 module goes through device.createShaderModule and
// getCompilationInfo, layouts are counted per stage, and four readbacks pin the
// GPU semantics the Node WGSL test cannot (mix order, bilinear axes, raw depth
// PCF, half-res GTAO on a flat reverse-Z plane). Compile and readback only.
const E2_ENTRY = `
import * as T from 'three/webgpu';
import { Fn, If, float, globalId, instancedArray, int, ivec2, normalWorld, positionWorld, textureLoad, uint, uniform, vec2, vec3 } from 'three/tsl';
import { CascadeUniforms, bilerp, contactTrace, createShadowTextures, keyVisibilityNode, pcssCascade } from './src/render/webgpu/shadows-csm';
import { GtaoCompute, occlusionNode } from './src/render/webgpu/gtao-compute';
import { ShVolumeGPU, irradianceEvaluator } from './src/render/webgpu/gi-probes';
import { CloudSheet, FroxelFog, airEvaluator } from './src/render/webgpu/froxel-fog';

async function readFloats(renderer, count, body) {
  const buf = instancedArray(count, 'float');
  const k = Fn(() => { const i = globalId.x; If(i.lessThan(uint(count)), () => { buf.element(i).assign(body(i)); }); })()
    .compute(count, [64]);
  renderer.compute(k);
  const out = new Float32Array(await renderer.getArrayBufferAsync(buf.value));
  k.dispose();
  return Array.from(out.subarray(0, count));
}

async function fillDepth(renderer, depthTexture, value, color) {
  const w = depthTexture.image.width, h = depthTexture.image.height;
  const rt = new T.RenderTarget(w, h, { type: T.HalfFloatType, depthBuffer: true, depthTexture });
  renderer.setRenderTarget(rt);
  renderer.setClearDepth(value);
  renderer.setClearColor(color ?? new T.Color(0, 0, 0), 1);
  renderer.clear(true, true, false);
  renderer.setRenderTarget(null);
  return rt;
}

export async function probe() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return { adapter: false };
  const device = await adapter.requestDevice();
  const compileErrors = [], validationErrors = [], pending = [], modules = { vertex: 0, fragment: 0, compute: 0 };
  let maxSamplers = 0, maxTextures = 0, maxStorage = 0, layouts = 0;
  device.addEventListener('uncapturederror', e => validationErrors.push(e.error.message.slice(0, 300)));
  const compile = device.createShaderModule.bind(device), layout = device.createPipelineLayout.bind(device);
  const bind = device.createBindGroupLayout.bind(device), entries = new WeakMap();
  device.createBindGroupLayout = d => { const r = bind(d); entries.set(r, d.entries); return r; };
  device.createPipelineLayout = d => {
    const slots = d.bindGroupLayouts.flatMap(g => entries.get(g) || []);
    for (const stage of [GPUShaderStage.VERTEX, GPUShaderStage.FRAGMENT, GPUShaderStage.COMPUTE]) {
      const v = slots.filter(s => (s.visibility & stage) !== 0);
      maxSamplers = Math.max(maxSamplers, v.filter(s => s.sampler).length);
      maxTextures = Math.max(maxTextures, v.filter(s => s.texture).length);
      maxStorage = Math.max(maxStorage, v.filter(s => s.storageTexture).length);
    }
    layouts++;
    return layout(d);
  };
  device.createShaderModule = d => {
    const code = d.code, stage = code.includes('@compute') ? 'compute' : code.includes('@vertex') ? 'vertex' : 'fragment';
    modules[stage]++;
    const m = compile(d);
    pending.push(m.getCompilationInfo().then(info => {
      for (const msg of info.messages) if (msg.type === 'error')
        compileErrors.push(stage + ' ' + msg.message + ' | ' + (code.split('\\n')[msg.lineNum - 1] || '').trim().slice(0, 160));
    }));
    return m;
  };
  const renderer = new T.WebGPURenderer({ device, antialias: false });
  await renderer.init();
  renderer.setSize(64, 64, false);
  const sites = { ground: () => float(0), cover: () => float(0.6), visibility: () => float(1), valley: () => float(1) };

  // Readback 1: clear D32 = 0.5, receiver at light uvz (0.5, 0.5, 0.5) on Smooth, C0 and C2.
  const high = createShadowTextures(false), low = createShadowTextures(true), u = new CascadeUniforms();
  for (const m of [...high.maps, ...low.maps]) await fillDepth(renderer, m, 0.5);
  [1280, 896, 768].forEach((size, i) => { u.matrix[i].value.identity(); u.params[i].value.set(0.001, 100, size, 1); });
  const ul = new CascadeUniforms();
  ul.matrix[0].value.identity(); ul.params[0].value.set(0.001, 100, 1024, 1);
  const p = vec3(0.5, 0.5, 0.5), n = vec3(1, 0, 0);
  const [smooth] = await readFloats(renderer, 1, () => pcssCascade(low.maps[0], ul, 0, p, n, n, true));
  const [c0] = await readFloats(renderer, 1, () => pcssCascade(high.maps[0], u, 0, p, n, n, false));
  const [c2] = await readFloats(renderer, 1, () => pcssCascade(high.maps[2], u, 2, p, n, n, false));
  // Actual blockers: C0 cleared to 0.6 (nearer the light than z = 0.5) runs the search, penumbra and PCF.
  await fillDepth(renderer, high.maps[0], 0.6);
  const [c0Blocked] = await readFloats(renderer, 1, () => pcssCascade(high.maps[0], u, 0, p, n, n, false));

  // Readback 2: uniform R8 = 255 cloud sheet, vertical sun, amount 0.5, daylight 1.
  const cloud = new CloudSheet(48);
  cloud.data.fill(255); cloud.texture.needsUpdate = true;
  cloud.update(0, new T.Vector2(1, 0), 0, 0.5, 1, new T.Vector3(0, 1, 0));
  const cloudAt = [[5.625, 11.25], [11.25, 16.2], [16.2, 5.625], [0.3, 0.7]];
  const cloudOut = [];
  for (const [x, z] of cloudAt) cloudOut.push((await readFloats(renderer, 1, () => cloud.transmittance(vec3(x, 0, z))))[0]);

  // Readback 3: asymmetric 2×2 R8 ramp through bilerp; swapped axes or mix order change every value.
  const ramp = new T.DataTexture(new Uint8Array([0, 51, 153, 255]), 2, 2, T.RedFormat, T.UnsignedByteType);
  ramp.minFilter = ramp.magFilter = T.NearestFilter; ramp.generateMipmaps = false; ramp.needsUpdate = true;
  const v = [0, 51 / 255, 153 / 255, 1], fs = [[0.25, 0.75], [0.8, 0.1], [0.5, 0.5], [0, 1], [1, 0], [0.9, 0.6]];
  const bilerpOut = [];
  for (const [fx, fy] of fs) {
    const [got] = await readFloats(renderer, 1, () => bilerp(
      textureLoad(ramp, ivec2(0, 0), int(0)).r, textureLoad(ramp, ivec2(1, 0), int(0)).r,
      textureLoad(ramp, ivec2(0, 1), int(0)).r, textureLoad(ramp, ivec2(1, 1), int(0)).r, vec2(fx, fy)));
    const want = (1 - fy) * ((1 - fx) * v[0] + fx * v[1]) + fy * ((1 - fx) * v[2] + fx * v[3]);
    bilerpOut.push([got, want]);
  }

  // Readback 4: constant reverse-Z D32 = 0.03 at 1920×1200, oct normal (0.5, 0.5) facing the camera.
  // Every rotation phase 0..5 is read back on its own, all 576,000 half-res texels each.
  const camera = new T.PerspectiveCamera(60, 1.6, 0.1, 1000);
  camera.updateMatrixWorld();
  const near = 0.1, far = 1000, e = camera.projectionMatrix.elements;
  e[10] = near / (far - near); e[14] = near * far / (far - near); e[11] = -1; e[15] = 0;
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  const depth = new T.DepthTexture(1920, 1200, T.FloatType);
  const prepass = await fillDepth(renderer, depth, 0.03, new T.Color(0.5, 0.5, 0));
  const normalPx = await renderer.readRenderTargetPixelsAsync(prepass, 960, 600, 1, 1);
  const gtao = new GtaoCompute({ depth, normals: prepass.texture, normalEncoding: 'oct' });
  const W = gtao.width, H = gtao.height;
  const phaseVis = async (g, phase) => {
    g.uniforms.update(camera, new T.Vector3(0, 0, 1), phase, true);
    g.run(renderer);
    return readFloats(renderer, W * H, i => textureLoad(g.result, ivec2(int(i.mod(uint(W))), int(i.div(uint(W)))), int(0)).z);
  };
  const flat = [];
  for (let phase = 0; phase < 6; phase++) {
    const vis = await phaseVis(gtao, phase);
    let below = 0, notOne = 0, min = 1;
    for (const x of vis) { if (x < 0.9) below++; if (x < 1) notOne++; min = Math.min(min, x); }
    flat.push({ phase, texels: vis.length, below, notOne, min });
  }
  const guideZ = await readFloats(renderer, 1, () => textureLoad(gtao.raw, ivec2(480, 300), int(0)).x);

  // Positive control: a raised plateau (D32 0.033, 3.02 m) over the right half of the 0.030 (3.32 m) plane.
  // The 0.30 m step must darken the low strip beside it while open strips stay exactly 1.
  const stepDepth = new T.DepthTexture(1920, 1200, T.FloatType);
  const stepTarget = await fillDepth(renderer, stepDepth, 0.03, new T.Color(0.5, 0.5, 0));
  {
    const quad = new T.Mesh(new T.PlaneGeometry(1, 2), new T.MeshBasicNodeMaterial());
    quad.position.x = 0.5; quad.frustumCulled = false;
    quad.material.depthNode = float(0.033); quad.material.depthTest = false; quad.material.colorWrite = false;
    const s2 = new T.Scene(); s2.add(quad);
    renderer.autoClear = false;
    renderer.setRenderTarget(stepTarget);
    renderer.render(s2, new T.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    renderer.setRenderTarget(null);
    renderer.autoClear = true;
  }
  const stepGtao = new GtaoCompute({ depth: stepDepth, normals: stepTarget.texture, normalEncoding: 'oct' });
  const stepDepthPx = [];
  for (const x of [400, 1500]) stepDepthPx.push((await readFloats(renderer, 1, () => textureLoad(stepDepth, ivec2(x, 600), int(0)).x))[0]);
  const step = [];
  for (let phase = 0; phase < 6; phase++) {
    const vis = await phaseVis(stepGtao, phase);
    const band = (x0, x1) => {
      let min = 1, max = 0, sum = 0, n = 0;
      for (let y = 100; y < 500; y++) for (let x = x0; x < x1; x++) { const v = vis[y * W + x]; min = Math.min(min, v); max = Math.max(max, v); sum += v; n++; }
      return { min, max, mean: sum / n };
    };
    step.push({ phase, occluded: band(474, 480), openLow: band(0, 400), openHigh: band(480, 960) });
  }
  // Compile every remaining E2 kernel and both bridge variants on both tiers and parities.
  const sh = new ShVolumeGPU(sites), shLow = new ShVolumeGPU(sites, 512);
  const grid = { originX: 0, originZ: 0, minGround: 0 };
  const light = { zenith: new T.Color(0.3, 0.4, 0.6), horizon: new T.Color(0.5, 0.5, 0.5), keyRadiance: new T.Color(3, 3, 3),
    keyDir: new T.Vector3(0.3, 0.9, 0.2).normalize(), leafAlbedo: new T.Color(0.1, 0.2, 0.05), earthAlbedo: new T.Color(0.2, 0.15, 0.1), wet: 0 };
  for (let f = 0; f < 2; f++) { sh.update(renderer, grid, light, 1, 0, f / 60); shLow.update(renderer, grid, light, 1, 0, f / 60); }
  const fog = new FroxelFog({ ...sites, cloud: q => cloud.transmittance(q) }), fogLow = new FroxelFog({ ...sites, cloud: () => float(1) }, true);
  const view = new T.PerspectiveCamera(50, 1.6, 0.1, 1000);
  view.position.set(0, 2, 6); view.lookAt(0, 1, 0); view.updateMatrixWorld();
  const black = new T.Color(0, 0, 0);
  const fogFrame = { camera: view, previousViewProjection: view.projectionMatrix.clone().multiply(view.matrixWorldInverse), serial: 0,
    elapsed: 0, hourEAT: 6.5, humidity: 0.5, rain: 0, wind: 0.3, windDir: new T.Vector2(1, 0), keyDir: light.keyDir,
    keyRadiance: new T.Color(2, 2, 2), ambient: new T.Color(0.2, 0.2, 0.25), moonDir: new T.Vector3(0, 1, 0), moonRadiance: black,
    flash: black, clearance: true, reset: true, cut: false, speed: 0 };
  for (const f of [fog, fogLow]) for (let k = 0; k < 2; k++) { f.update({ ...fogFrame, serial: k, reset: k === 0 }); f.run(renderer); }

  const keyDir = uniform(new T.Vector3(0.3, 0.9, 0.2).normalize()), sky = d => vec3(d.y.mul(0.5).add(0.5));
  const scene = new T.Scene(), add = node => {
    const m = new T.MeshBasicNodeMaterial(); m.colorNode = node;
    const mesh = new T.Mesh(new T.BoxGeometry(), m); mesh.frustumCulled = false; scene.add(mesh);
  };
  {
    const vis = keyVisibilityNode(high.maps, u, keyDir, false, q => cloud.transmittance(q));
    const irr = irradianceEvaluator(sh.atlas, sh.uniforms.min, sky), q = positionWorld, nn = normalWorld;
    const ao = occlusionNode(gtao, nn, float(1)), air = airEvaluator(fog)(q);
    add(irr(q, nn).add(irr(q, nn.negate())).add(irr(q, vec3(0, 1, 0))).mul(ao.b).add(vec3(vis(q, nn).mul(ao.a)))
      .mul(air.a.oneMinus()).add(air.rgb));
  }
  {
    const vis = keyVisibilityNode(low.maps, ul, keyDir, true, () => float(1));
    const irr = irradianceEvaluator(shLow.atlas, shLow.uniforms.min, sky), q = positionWorld, nn = normalWorld;
    const ao = occlusionNode(null, nn, float(0)), air = airEvaluator(fogLow)(q);
    add(irr(q, nn).mul(ao.b).add(vec3(vis(q, nn).mul(ao.a))).mul(air.a.oneMinus()).add(air.rgb));
  }
  add(vec3(contactTrace({ depth, viewProjection: gtao.uniforms.viewProjection, cameraPosition: gtao.uniforms.cameraPosition,
    near: float(0.1), far: float(1000), size: vec2(1920, 1200) }, positionWorld, normalWorld, keyDir)));
  const target = new T.RenderTarget(64, 64, { type: T.HalfFloatType });
  renderer.setRenderTarget(target);
  await renderer.compileAsync(scene, view);
  renderer.render(scene, view);
  renderer.setRenderTarget(null);
  await device.queue.onSubmittedWorkDone();
  await Promise.all(pending);
  const total = modules.vertex + modules.fragment + modules.compute;
  return {
    adapter: true, modules: total, compileErrors, validationErrors, maxSamplers, maxTextures,
    shadow: { smooth, c0, c2 }, c0Blocked, cloud: cloudOut, bilerp: bilerpOut, flat, step,
    summary: { modules, layouts, maxSamplers, maxTextures, maxStorage, shadow: { smooth, c0, c2 }, c0Blocked, cloud: cloudOut,
      bilerp: bilerpOut, gtaoFlat: flat, gtaoStep: step, stepDepth: stepDepthPx, guideZ, normal: [normalPx[0], normalPx[1]] },
  };
}
`;

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PLAYWRIGHT = homedir() + '/.cache/chimpbench/playwright/node_modules/playwright-core/index.mjs';

interface Band { min: number; max: number; mean: number }
interface E2ChromeResult {
  adapter: boolean; modules: number; compileErrors: string[]; validationErrors: string[];
  maxSamplers: number; maxTextures: number; shadow: Record<string, number>; cloud: number[];
  bilerp: [number, number][]; c0Blocked: number; summary: unknown;
  flat: { phase: number; texels: number; below: number; notOne: number; min: number }[];
  step: { phase: number; occluded: Band; openLow: Band; openHigh: Band }[];
}

async function runE2Chrome(): Promise<E2ChromeResult> {
  const { build } = await import('vite');
  const { chromium } = await import(pathToFileURL(PLAYWRIGHT).href);
  const name = process.cwd() + '/tests/render-env-e2-chrome-fixture.ts';
  const out = await build({
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    plugins: [{ name: 'e2-webgpu', resolveId: (id: string) => id === name ? name : null,
      load: (id: string) => id === name ? E2_ENTRY.replaceAll("'./src/", "'../src/") : null }],
    build: { write: false, minify: false, lib: { entry: name, formats: ['es'] } },
  });
  if (!Array.isArray(out)) throw Error('Expected in-memory ESM output');
  const js = (out[0].output[0] as { code: string }).code;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'] });
  try {
    const page = await browser.newPage(), errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    await page.route('**/*', (r: { request(): { url(): string }; fulfill(x: { contentType: string; body: string }): Promise<void> }) =>
      r.request().url().endsWith('.js') ? r.fulfill({ contentType: 'text/javascript', body: js })
        : r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
    await page.goto('http://localhost/');
    const r: E2ChromeResult = await page.evaluate("import('/e2.js').then(m => m.probe())").catch((e: Error) => {
      throw Error([e.message, ...errors.slice(0, 4)].join('\n'));
    });
    r.validationErrors = [...(r.validationErrors ?? []), ...errors.filter(e => !/WebGPU is experimental/.test(e))];
    return r;
  } finally {
    await browser.close();
  }
}

test('E2 Chrome WebGPU: real shader compile, binding limits and readbacks (E2_WEBGPU=1)',
  { skip: process.env.E2_WEBGPU !== '1' && 'set E2_WEBGPU=1 to run in headless Chrome', timeout: 300_000 },
  async t => {
    assert.ok(existsSync(CHROME) && existsSync(PLAYWRIGHT), 'needs installed Chrome and cached Playwright');
    const r = await runE2Chrome();
    t.diagnostic(JSON.stringify(r.summary));
    assert.equal(r.adapter, true, 'WebGPU adapter available');
    assert.ok(r.modules >= 20, `compiled ${r.modules} shader modules`);
    assert.deepEqual(r.compileErrors, [], 'getCompilationInfo errors');
    assert.deepEqual(r.validationErrors, [], 'uncaptured validation errors');
    assert.ok(r.maxSamplers <= 6 && r.maxTextures <= 16, `per-stage samplers ${r.maxSamplers}, textures ${r.maxTextures}`);
    for (const [k, v] of Object.entries(r.shadow)) close(v, 1, 1e-6, `clear D32 0.5 visibility ${k}`);
    for (const v of r.cloud) close(v, 0.3, 1e-5, 'uniform R8 255 cloud transmittance');
    r.bilerp.forEach(([got, want], i) => close(got, want, 1e-5, `asymmetric 2×2 bilinear sample ${i}`));
    close(r.c0Blocked, 0, 1e-6, 'C0 with actual blockers runs search + PCF and is fully shadowed');
    assert.deepEqual(r.flat.map(f => f.phase), [0, 1, 2, 3, 4, 5]);
    for (const f of r.flat) {
      assert.equal(f.texels, 960 * 600);
      assert.equal(f.below, 0, `flat plane phase ${f.phase}: texels < 0.90`);
      assert.equal(f.notOne, 0, `flat plane phase ${f.phase}: texels < 1.0 (min ${f.min})`);
    }
    for (const s of r.step) {
      // The six half-res columns beside a 0.30 m wall: clearly darker on every texel, mean in 0.45–0.80, never black.
      assert.ok(s.occluded.mean >= 0.45 && s.occluded.mean <= 0.8, `step phase ${s.phase}: occluded strip mean ${s.occluded.mean}`);
      assert.ok(s.occluded.max < 0.9 && s.occluded.min > 0.3, `step phase ${s.phase}: occluded strip ${s.occluded.min}..${s.occluded.max}`);
      assert.equal(s.openLow.min, 1, `step phase ${s.phase}: open low strip`);
      assert.equal(s.openHigh.min, 1, `step phase ${s.phase}: open plateau`);
    }
  });
