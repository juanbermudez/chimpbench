// Shared look constants and reference math (src/render/creatures/lookdev.ts): the wet-coat rules behind GV-2 and
// GV-7, root-only cavity, energy conservation of the fur lobes, soil masks, skin diffusion and transmission (GV-8),
// corneal refraction bounded by the iris, pupil and sclera limits, a closed mouth that is never lit inside, and the
// GLSL / WGSL constant blocks both shader front ends read.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOOKDEV, createEyeInput, createEyeSample, createFurInput, createFurLobes, createSkinSSS, evalEyeRefraction, evalMouthOcclusion,
  evalSkinSSS, evaluateFurLobes, floatLiteral, furCavity, lookdevGLSL, lookdevWGSL, mouthAperture, pupilRatio, scleraAlbedo,
  skinLutUV, skinSpecular, soilMasks, wetFactors, type FurInput,
} from '../src/render/creatures/lookdev';

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function unit(rand: () => number): [number, number, number] {
  for (;;) {
    const x = 2 * rand() - 1, y = 2 * rand() - 1, z = 2 * rand() - 1, l = Math.hypot(x, y, z);
    if (l > 1e-3 && l <= 1) return [x / l, y / l, z / l];
  }
}
const close = (a: number, b: number, eps = 1e-12) => Math.abs(a - b) <= eps;
const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** A coat point lit from the front-left, seen head on. */
function coat(): FurInput {
  const f = createFurInput();
  Object.assign(f, { tx: 0, ty: 1, tz: 0, nx: 0, ny: 0, nz: 1, lx: 0.4, ly: 0.3, lz: Math.sqrt(1 - 0.25), vx: 0, vy: 0, vz: 1,
    along: 0.1, ao: 0.8, r: 0.12, g: 0.09, b: 0.07, coat: 0, wet: 0 });
  return f;
}

// ---------------------------------------------------------------------------------------------------------------
// One truth

test('LOOKDEV is frozen all the way down, with the IOR, reactive values and wet rules the plan fixes', () => {
  const walk = (o: object, path: string) => {
    assert.ok(Object.isFrozen(o), `${path} is frozen`);
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') walk(v, `${path}.${k}`);
  };
  walk(LOOKDEV, 'LOOKDEV');
  assert.throws(() => { (LOOKDEV.eye as { ior: number }).ior = 1.5; }, TypeError);
  assert.equal(LOOKDEV.eye.ior, 1.376);
  assert.equal(LOOKDEV.eye.reactive, 0.35); assert.equal(LOOKDEV.reactive.eyeHighlight, 0.35);
  assert.equal(LOOKDEV.reactive.cardInterior, 0.12); assert.equal(LOOKDEV.reactive.cardEdge, 0.55);
  assert.deepEqual([LOOKDEV.fur.wetAlbedo, LOOKDEV.fur.wetRoughness, LOOKDEV.fur.wetClump], [0.35, 0.5, 0.8]);
  assert.equal(LOOKDEV.fur.actorAdditiveLight, 0, 'no actor-only light');
  assert.ok(LOOKDEV.fur.primaryShift > 0 && LOOKDEV.fur.secondaryShift < 0, 'R toward the root, TRT toward the tip');
});

test('the GLSL and WGSL blocks declare every LOOKDEV number once, under the same names, as floats', () => {
  let leaves = 0;
  const count = (o: object) => { for (const v of Object.values(o)) if (typeof v === 'number' || Array.isArray(v)) leaves++; else count(v); };
  count(LOOKDEV);
  const glsl = lookdevGLSL().split('\n'), wgsl = lookdevWGSL().split('\n');
  assert.equal(glsl.length, leaves); assert.equal(wgsl.length, leaves);
  const name = (l: string) => l.match(/(LD_[A-Z0-9_]+)/)![1];
  assert.deepEqual(glsl.map(name), wgsl.map(name));
  assert.equal(new Set(glsl.map(name)).size, leaves, 'names are unique');
  assert.ok(glsl.includes('const float LD_EYE_IOR = 1.376;'), 'IOR in GLSL');
  assert.ok(wgsl.includes('const LD_EYE_IOR: f32 = 1.376;'), 'IOR in WGSL');
  assert.ok(glsl.includes('const float LD_FUR_ACTOR_ADDITIVE_LIGHT = 0.0;'), 'integers become floats');
  assert.ok(glsl.includes('const vec3 LD_SOIL_MUD_ALBEDO = vec3(0.16, 0.12, 0.085);'), 'tuples become vec3');
  assert.ok(wgsl.includes('const LD_SKIN_SPEC_WEIGHT: vec2f = vec2f(0.85, 0.15);'), 'pairs become vec2f');
  for (const l of [...glsl, ...wgsl]) {
    const rhs = l.split('=')[1].replace(/vec[234]f?\(/, '');
    for (const n of rhs.match(/-?[0-9][0-9.e+-]*/g)!) assert.ok(/[.e]/.test(n), `${n} in "${l}" is a float literal`);
  }
  assert.equal(floatLiteral(2), '2.0'); assert.equal(floatLiteral(-0.5), '-0.5'); assert.equal(floatLiteral(1e-7), '1e-7');
  assert.throws(() => floatLiteral(NaN));
});

// ---------------------------------------------------------------------------------------------------------------
// Fur

test('GV-2 wet coat: albedo × 0.65, primary roughness × 0.5 and clump contrast × 1.8 at wet = 1, exactly neutral at 0', () => {
  const w = new Float64Array(3);
  assert.deepEqual([...wetFactors(0, w)], [1, 1, 1]);
  assert.deepEqual([...wetFactors(1, w)], [0.65, 0.5, 1.8]);
  assert.deepEqual([...wetFactors(2, w)], [0.65, 0.5, 1.8], 'clamped');
  const f = coat(), dry = evaluateFurLobes(f, createFurLobes());
  f.wet = 1;
  const wet = evaluateFurLobes(f, createFurLobes());
  for (const c of ['R', 'G', 'B'] as const) assert.ok(close(wet[`albedo${c}`] / dry[`albedo${c}`], 0.65), `albedo ${c}`);
  assert.ok(close(wet.primaryRoughness / dry.primaryRoughness, 0.5), 'primary roughness');
  assert.equal(wet.secondaryRoughness, dry.secondaryRoughness, 'only the primary lobe sharpens');
  assert.ok(close(wet.clumpContrast / dry.clumpContrast, 1.8), 'clump contrast');
  // Root darkening is the contrast: (1 − cavity) grows by the same 1.8 while it is not clamped.
  assert.ok(close((1 - wet.cavity) / (1 - dry.cavity), 1.8), `cavity ${dry.cavity} → ${wet.cavity}`);
  assert.ok(wet.diffR < dry.diffR, 'a wet coat is darker');
});

test('GV-7 budget: a soaked coat loses 25–40% of its mean albedo and dries back exactly', () => {
  const f = coat(), out = createFurLobes();
  const mean = () => (out.albedoR + out.albedoG + out.albedoB) / 3;
  evaluateFurLobes(f, out); const dry = mean();
  f.wet = 1; evaluateFurLobes(f, out); const soaked = mean();
  const drop = 1 - soaked / dry;
  assert.ok(drop >= 0.25 && drop <= 0.40, `albedo drop ${drop}`);
  f.wet = 0; evaluateFurLobes(f, out);
  assert.equal(mean(), dry);
});

test('cavity darkens roots only: exactly none from cavityRootEnd to the tip, for any AO and wetness', () => {
  const rand = rng(1);
  for (let i = 0; i < 2000; i++) {
    const along = LOOKDEV.fur.cavityRootEnd + rand() * (1 - LOOKDEV.fur.cavityRootEnd);
    assert.equal(furCavity(along, rand(), rand()), 1);
  }
  assert.equal(furCavity(1, 0, 1), 1, 'tip, fully occluded, soaked');
  assert.ok(furCavity(0, 0.5, 0) < furCavity(0.2, 0.5, 0), 'darker at the root than partway up');
  assert.equal(furCavity(0, 1, 1), 1, 'open AO never darkens');
  assert.ok(furCavity(0, 0, 1) >= 0, 'clamped at 0');
});

test('energy: R + TRT + TT + diffuse ≤ 1 per channel and every term ≥ 0 over 20,000 random configurations', () => {
  const rand = rng(42), f = createFurInput(), out = createFurLobes();
  let worst = 0;
  for (let i = 0; i < 20000; i++) {
    const t = unit(rand), n = unit(rand), l = unit(rand), v = unit(rand);
    Object.assign(f, { tx: t[0], ty: t[1], tz: t[2], nx: n[0], ny: n[1], nz: n[2], lx: l[0], ly: l[1], lz: l[2], vx: v[0], vy: v[1], vz: v[2],
      along: rand(), ao: rand(), r: rand(), g: rand(), b: rand(), coat: 2 * rand() - 1, wet: rand() });
    if (i % 7 === 0) { f.r = f.g = f.b = 1; f.ao = 1; f.coat = -1; }   // brightest coat, nothing taken away
    if (i % 11 === 0) { f.lx = f.vx; f.ly = f.vy; f.lz = f.vz; }        // mirror configuration
    evaluateFurLobes(f, out);
    for (const k of ['R', 'trtR', 'trtG', 'trtB', 'ttR', 'ttG', 'ttB', 'diffR', 'diffG', 'diffB'] as const) assert.ok(out[k] >= 0, `${k} ${out[k]}`);
    worst = Math.max(worst, out.totalR, out.totalG, out.totalB);
  }
  assert.ok(worst <= 1 + 1e-12, `worst total ${worst}`);
  assert.ok(worst > 0.85, `the bound is approached, not trivially met (${worst})`);
});

test('the white primary peaks toward the root and the coat-tinted secondary toward the tip', () => {
  const f = coat(), out = createFurLobes();
  f.along = 0.9; f.ao = 1; f.r = 0.2; f.g = 0.1; f.b = 0.05;
  // Light swept in the plane of the strand (T = +Y root to tip, N = +Z), seen head on: H·T follows the light.
  let bestR = -1, atR = 0, bestTRT = -1, atTRT = 0;
  for (let k = -400; k <= 400; k++) {
    const a = (k / 400) * 1.2;
    f.lx = 0; f.ly = Math.sin(a); f.lz = Math.cos(a);
    evaluateFurLobes(f, out);
    const hy = Math.sin(a / 2);
    if (out.R > bestR) { bestR = out.R; atR = hy; }
    if (out.trtB > bestTRT) { bestTRT = out.trtB; atTRT = hy; }
  }
  assert.ok(atR < 0, `R peaks with H toward the root (H·T = ${atR})`);
  assert.ok(atTRT > 0, `TRT peaks with H toward the tip (H·T = ${atTRT})`);
  evaluateFurLobes(f, out);
  assert.ok(out.trtR > out.trtB, 'TRT carries the coat tint');
});

test('a back-lit rim transmits forward; a front-lit coat transmits nothing', () => {
  const f = coat(), out = createFurLobes();
  // Silhouette: N ⟂ V, the light straight behind the strand.
  Object.assign(f, { nx: 1, ny: 0, nz: 0, lx: 0, ly: 0, lz: -1, vx: 0, vy: 0, vz: 1 });
  evaluateFurLobes(f, out);
  assert.ok(out.ttR > 0, `TT ${out.ttR}`);
  Object.assign(f, coat());
  evaluateFurLobes(f, out);
  assert.equal(out.ttR, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// Mud and dust

test('soil masks: zero with clean rows, highest at the feet, gone above the line, crevices first, dust higher than mud', () => {
  const m = new Float64Array(2), size = 1.5;
  for (const h of [0, 0.2, 0.6, 1.2]) for (const c of [0, 0.5, 1]) assert.deepEqual([...soilMasks(h, c, 0, 0, size, m)], [0, 0]);
  // Mud line at 0.42 · size above the feet with a 0.06 · size soft edge.
  const line = LOOKDEV.soil.mudHeight * size;
  const feet = soilMasks(0, 0.5, 1, 1, size, m).slice();
  const shin = soilMasks(0.5 * line, 0.5, 1, 1, size, m).slice();
  const atLine = soilMasks(line, 0.5, 1, 1, size, m).slice();
  const crown = soilMasks(1.5, 0.5, 1, 1, size, m).slice();
  assert.ok(feet[0] > 0 && shin[0] === feet[0], `full cover below the line ${feet[0]} ${shin[0]}`);
  assert.ok(close(atLine[0], 0.5 * feet[0], 1e-12), `half at the line ${atLine[0]}`);
  assert.equal(crown[0], 0); assert.equal(crown[1], 0);
  assert.ok(atLine[1] > atLine[0], 'dust reaches higher than mud');
  const concave = soilMasks(0.1, 0, 1, 0, size, m)[0], convex = soilMasks(0.1, 1, 1, 0, size, m)[0];
  assert.ok(concave > convex, 'crevices hold mud');
  const little = soilMasks(0.1, 0.5, 0.2, 0, size, m)[0];
  assert.ok(little < soilMasks(0.1, 0.5, 1, 0, size, m)[0], 'more mud, more cover');
});

// ---------------------------------------------------------------------------------------------------------------
// Skin

test('skin LUT coordinates come from (N·L, curvature) and stay in [0, 1]', () => {
  const uv = new Float64Array(2);
  assert.deepEqual([...skinLutUV(-1, 0, uv)], [0, 0]);
  assert.deepEqual([...skinLutUV(1, 1e6, uv)], [1, 1]);
  skinLutUV(0, 40, uv);
  assert.equal(uv[0], 0.5); assert.ok(close(uv[1], 40 * LOOKDEV.skin.curvatureScale), `v ${uv[1]}`);
});

test('GV-8 skin: red-to-green at the shadow edge ≥ 8% above the lit side; a back-lit 3 mm ear transmits ≥ 5% of the key', () => {
  const s = createSkinSSS(), curvature = 60;   // a cheek or brow, 1/m
  evalSkinSSS(1, curvature, 0.02, s);
  const lit = s.diffR / s.diffG;
  evalSkinSSS(0.02, curvature, 0.02, s);
  const edge = s.diffR / s.diffG;
  assert.ok(edge >= 1.08 * lit, `edge R/G ${edge} vs lit ${lit}`);
  evalSkinSSS(1, 0, 0, s);
  assert.deepEqual([s.diffR, s.diffG, s.diffB], [1, 1, 1], 'fully lit skin is white before albedo');
  evalSkinSSS(-1, 100, 0.003, s);
  const ear = lum(s.transR, s.transG, s.transB);
  assert.ok(ear >= 0.05, `3 mm ear transmits ${ear}`);
  evalSkinSSS(-1, 100, 0.0015, s);
  assert.ok(lum(s.transR, s.transG, s.transB) > ear, 'thinner transmits more');
  evalSkinSSS(1, 100, 0.003, s);
  assert.deepEqual([s.transR, s.transG, s.transB], [0, 0, 0], 'front-lit: no transmission');
  evalSkinSSS(-1, 100, 0.05, s);
  assert.ok(lum(s.transR, s.transG, s.transB) < 1e-6, 'a 5 cm hand does not glow');
});

test('two specular lobes: finite, non-negative, zero below the horizon, peaking at the mirror direction', () => {
  assert.equal(skinSpecular(1, 0, 1, 1), 0); assert.equal(skinSpecular(1, -0.3, 1, 1), 0);
  const peak = skinSpecular(1, 0.7, 0.7, 0.7), off = skinSpecular(0.8, 0.7, 0.7, 0.7);
  assert.ok(Number.isFinite(peak) && peak > off && off > 0, `${peak} ${off}`);
});

// ---------------------------------------------------------------------------------------------------------------
// Eyes

test('GV-4 corneal refraction: straight on maps to the centre, Snell holds at the cornea, and every hit stays in the iris', () => {
  const e = createEyeInput(), out = createEyeSample(), E = LOOKDEV.eye;
  evalEyeRefraction(e, out);
  assert.ok(Math.abs(out.u) < 1e-12 && Math.abs(out.v) < 1e-12 && out.r < 1e-12, 'centre');
  assert.equal(out.inPupil, 1);
  // Snell at an off-axis corneal point and an oblique view.
  Object.assign(e, { px: 0.6, py: -0.2, vx: 0.5, vy: 0.1, vz: Math.sqrt(1 - 0.26) });
  evalEyeRefraction(e, out);
  const x = 0.6 * E.irisRadius, y = -0.2 * E.irisRadius, cz = E.chamberDepth - E.corneaRadius;
  const z = cz + Math.sqrt(E.corneaRadius ** 2 - x * x - y * y), n = [x / E.corneaRadius, y / E.corneaRadius, (z - cz) / E.corneaRadius];
  const sinOf = (d: number[]) => { const c = d[0] * n[0] + d[1] * n[1] + d[2] * n[2]; return Math.sqrt(Math.max(0, 1 - c * c)); };
  const sinI = sinOf([-e.vx, -e.vy, -e.vz]), sinT = sinOf([out.dx, out.dy, out.dz]);
  assert.ok(close(sinI, E.ior * sinT, 1e-12), `sin i ${sinI} = ${E.ior} · sin t ${sinT}`);
  // Sweep: corneal points over the iris, views up to 85° off axis.
  const rand = rng(9);
  let maxR = 0, clamped = 0, shifted = 0;
  for (let i = 0; i < 20000; i++) {
    const a = rand() * 2 * Math.PI, rr = Math.sqrt(rand()), th = rand() * (85 * Math.PI / 180), ph = rand() * 2 * Math.PI;
    Object.assign(e, { px: rr * Math.cos(a), py: rr * Math.sin(a), vx: Math.sin(th) * Math.cos(ph), vy: Math.sin(th) * Math.sin(ph), vz: Math.cos(th) });
    evalEyeRefraction(e, out);
    assert.ok(Number.isFinite(out.u) && Number.isFinite(out.v), 'finite');
    maxR = Math.max(maxR, Math.hypot(out.u, out.v));
    if (out.clamped) clamped++;
    if (Math.hypot(out.u - e.px, out.v - e.py) > 0.05) shifted++;
  }
  assert.ok(maxR <= 1 + 1e-12, `max iris radius ${maxR}`);
  assert.ok(clamped < 20000 * 0.25, `grazing views held at the limbus: ${clamped}`);
  assert.ok(shifted > 20000 * 0.5, `refraction moves the iris under oblique views: ${shifted}`);
});

test('GV-6 eye limits: pupil in [0.25, 0.60] (default at 0), sclera ≤ 0.75, limbal ring dark at the edge, pupil black', () => {
  assert.equal(pupilRatio(0), LOOKDEV.eye.pupilDefault);
  assert.equal(pupilRatio(0.05), 0.25); assert.equal(pupilRatio(0.9), 0.60); assert.equal(pupilRatio(0.4), 0.4);
  for (let y = 0; y <= 1; y += 0.125) assert.ok(scleraAlbedo(y) <= 0.75, `sclera ${scleraAlbedo(y)}`);
  assert.equal(scleraAlbedo(5), 0.75);
  const e = createEyeInput(), out = createEyeSample();
  e.tone = 1;
  evalEyeRefraction(e, out);
  assert.deepEqual([out.irisR, out.irisG, out.irisB], [0, 0, 0], 'pupil');
  Object.assign(e, { px: 0.7 });
  evalEyeRefraction(e, out);
  const mid = out.irisR;
  assert.ok(out.r > out.pupil && mid > 0, `iris at r ${out.r}`);
  Object.assign(e, { px: 1, vx: 0.3, vz: Math.sqrt(1 - 0.09) });
  evalEyeRefraction(e, out);
  if (out.r >= 0.999) assert.ok(close(out.limbal, 1 - LOOKDEV.eye.limbalDarkening, 1e-9), `limbal ${out.limbal}`);
  assert.ok(out.limbal < 1, 'darker toward the limbus');
  e.tone = 0; Object.assign(e, { px: 0.7, vx: 0, vz: 1 });
  evalEyeRefraction(e, out);
  assert.ok(out.irisR < mid, 'tone 0 is darker than tone 1');
});

// ---------------------------------------------------------------------------------------------------------------
// Mouth

test('a closed mouth is exactly unlit inside; light grows with the jaw and lips and falls with depth', () => {
  for (let d = 0; d <= 1; d += 0.05) assert.ok(Object.is(evalMouthOcclusion(0, 0, d), 0), `closed at depth ${d}`);
  assert.equal(mouthAperture(0, 0), 0);
  assert.ok(Object.is(evalMouthOcclusion(-0.2, -1, 0.3), 0), 'negative weights clamp to closed');
  let prev = 0;
  for (let w = 0.05; w <= 1; w += 0.05) {
    const v = evalMouthOcclusion(w, 0, 0.5);
    assert.ok(v > prev, `rises with the jaw at ${w}`); prev = v;
  }
  assert.ok(evalMouthOcclusion(0, 1, 0.2) > 0, 'parted lips let some light in');
  assert.ok(evalMouthOcclusion(0, 1, 0.2) < evalMouthOcclusion(1, 0, 0.2), 'less than a dropped jaw');
  assert.ok(evalMouthOcclusion(0.3, 0, 0.9) < evalMouthOcclusion(0.3, 0, 0.1), 'deeper is darker when ajar');
  assert.equal(evalMouthOcclusion(1, 1, 1), 1, 'wide open');
});
