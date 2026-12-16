import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, ivec2, normalLocal, normalWorld, positionGeometry, positionView, positionWorld, texture, textureLoad, varying, vec2, vec3, vec4 } from 'three/tsl';
import { safeSurfaceNormal, specularAARoughness, tslSpecularAA } from '../src/render/webgpu/tsl-specular-aa';
import { capillaryWetness, porosity, tslCapillaryWetness, tslPorosity, tslWetMaterial, wetMaterial } from '../src/render/webgpu/tsl-wetness';
import { contactMudNormal, tslContactMud } from '../src/render/webgpu/tsl-contact-mud';
import { GRASS_REACH, grassBendReference, treeBendReference, tslGrassBend, tslTreeBend } from '../src/render/webgpu/tsl-wind-bend';
import { STAMP_SIZE, STAMP_SPAN } from '../src/render/env/occluders';
import { createShaderBuilder, reservedNames, stageBindings, type BuiltShader } from './helpers/wgsl-build';

const close = (actual: number, expected: number, epsilon = 1e-12) =>
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} differs from ${expected} by more than ${epsilon}`);

test('specular AA preserves flat normals and bounds the fourth-power roughness increment', () => {
  close(specularAARoughness(0, 0.23), 0.23);
  close(specularAARoughness(-0.01, 0.23), 0.23);
  close(specularAARoughness(0.035, 0.31) ** 4, 0.31 ** 4 + 0.07);
  close(specularAARoughness(0.5, 0.31) ** 4, 0.31 ** 4 + 0.18);
  assert.equal(specularAARoughness(0.5, 1), 1);
});

const drySoil = {
  albedo: [0.36, 0.16, 0.05], normal: [0.6, 0.8, 0], surfaceNormal: [0, 1, 0],
  roughness: 0.85, metallic: 0, submerged: 0, wetness: 0,
} as const;

test('porous soil darkens and smooths before a film forms, with the expected partial pore mixture', () => {
  assert.equal(porosity(0.3, 0), 0);
  close(porosity(0.55, 0.4), 0.3);
  const dry = wetMaterial(drySoil);
  assert.deepEqual(dry.albedo, drySoil.albedo);
  assert.equal(dry.roughness, drySoil.roughness);
  const damp = wetMaterial({ ...drySoil, wetness: 0.3 });
  const full = wetMaterial({ ...drySoil, wetness: 0.6 });
  assert.equal(damp.pores, 0.5);
  assert.equal(full.pores, 1);
  assert.equal(full.film, 0);
  close(damp.roughness, drySoil.roughness * 0.85);
  close(full.roughness, drySoil.roughness * 0.7);
  for (const [channel, dryChannel] of drySoil.albedo.entries()) {
    const soaked = dryChannel ** 1.6;
    close(full.albedo[channel], soaked);
    close(damp.albedo[channel], (dryChannel + soaked) / 2);
    assert.ok(soaked < dryChannel);
  }
});

test('metal has no pore response, and submerged soil keeps saturated pores with no water film', () => {
  const floodedMetal = wetMaterial({ ...drySoil, metallic: 1, wetness: 1, submerged: 1 });
  assert.deepEqual(floodedMetal.albedo, drySoil.albedo);
  assert.equal(floodedMetal.roughness, drySoil.roughness);
  assert.equal(floodedMetal.pores, 0);
  const coatedMetal = wetMaterial({ ...drySoil, metallic: 1, wetness: 0.3 });
  assert.deepEqual(coatedMetal.albedo, drySoil.albedo);
  assert.equal(coatedMetal.film, 0.3, 'nonporous surfaces form a film without filling pores');

  const flooded = wetMaterial({ ...drySoil, wetness: 1, submerged: 1 });
  const coated = wetMaterial({ ...drySoil, wetness: 1 });
  assert.equal(flooded.film, 0);
  assert.equal(flooded.pores, 1);
  close(flooded.roughness, drySoil.roughness * 0.7);
  assert.deepEqual(flooded.albedo, coated.albedo);
  assert.deepEqual(flooded.normal, drySoil.normal);
  assert.deepEqual(coated.normal, drySoil.surfaceNormal);
  close(coated.roughness, 0.07);
  const wall = wetMaterial({ ...drySoil, surfaceNormal: [1, 0, 0], wetness: 1 });
  assert.deepEqual(wall.normal, drySoil.normal);
});

const up = [0, 1, 0] as const;
const zero = [0, 0, 0] as const;
const opposing = [0, -1, 0] as const;
const nearlyOpposing = [1.5e-6, -Math.sqrt(1 - (1.5e-6) ** 2), 0] as const;

test('wetness, specular AA and mud choose a finite unit normal for cancelling or zero inputs', () => {
  for (const normal of [opposing, nearlyOpposing, zero]) {
    const wet = wetMaterial({ ...drySoil, normal, surfaceNormal: up, metallic: 1, roughness: 0.2, wetness: 0.5, submerged: 0 });
    assert.equal(wet.film, 0.5);
    assert.deepEqual(wet.normal, up);
    close(Math.hypot(...wet.normal), 1);
  }
  for (const normal of [zero, [1e-7, 0, 0] as const]) {
    const wet = wetMaterial({ ...drySoil, normal, surfaceNormal: zero });
    assert.deepEqual(wet.normal, up);
    assert.deepEqual(safeSurfaceNormal(normal, [0, 0, 2]), [0, 0, 1]);
    assert.deepEqual(safeSurfaceNormal(normal, zero), up);
    assert.deepEqual(contactMudNormal(normal, [0, 0]), up);
    const bumped = contactMudNormal(normal, [0.75, 0]);
    assert.deepEqual(bumped, [-0.6, 0.8, 0]);
    close(Math.hypot(...bumped), 1);
  }
  assert.deepEqual(contactMudNormal(opposing, [0, 0]), opposing);

  // R1 Finding 4: non-finite (NaN, +Infinity, -Infinity), invalid fallback, and extreme finite f32 inputs.
  for (const bad of [[NaN, 0, 0], [Infinity, 1, 0], [-Infinity, 1, 0], [0, -Infinity, 0], [1, NaN, 0]] as const) {
    assert.deepEqual(safeSurfaceNormal(bad, [0, 0, 2]), [0, 0, 1], `valid fallback for ${bad}`);
    assert.deepEqual(safeSurfaceNormal(bad, [NaN, 1, 0]), up, `world up for invalid candidate ${bad} and invalid fallback`);
    assert.deepEqual(safeSurfaceNormal(bad, [Infinity, 0, 0]), up, `world up for invalid candidate ${bad} and infinite fallback`);
    assert.deepEqual(safeSurfaceNormal(bad, zero), up);
  }
  assert.deepEqual(safeSurfaceNormal([1e20, 0, 0], up), [1, 0, 0], 'extreme finite f32 scales without squared overflow');
  const nearMax = safeSurfaceNormal([3e38, 4e38, 0], up);
  close(nearMax[0], 0.6); close(nearMax[1], 0.8); assert.equal(nearMax[2], 0);
  close(Math.hypot(...nearMax), 1);
  assert.deepEqual(safeSurfaceNormal(zero, [0, 1e20, 0]), [0, 1, 0], 'extreme finite fallback scales without overflow');
});

test('the capillary fringe reaches farther into porous banks and cavities retain more moisture', () => {
  close(capillaryWetness(0.015, 0, 0, 1), 0.5);
  close(capillaryWetness(0.1, 1, 0, 1), 0.5);
  assert.equal(capillaryWetness(0.1, 0, 0, 1), 0);
  assert.equal(capillaryWetness(0.2, 1, 0, 1), 0);
  close(capillaryWetness(1, 1, 0.4, 0), 0.5);
  assert.equal(capillaryWetness(1, 1, 0.9, 0), 1);
});

test('the bent grass centreline preserves length and its rotated up vector follows the tangent', () => {
  const bladeHeight = 1.4, tipAngle = 1.15, segments = 256;
  const along = [3, 4] as const, up = [0, 1, 0] as const;
  let previous = [0, 0, 0], measuredLength = 0;
  for (let i = 0; i <= segments; i++) {
    const h = bladeHeight * i / segments, a = tipAngle * i / segments;
    const { offset, normal } = grassBendReference(h, along, a, up);
    const point = [offset[0], h + offset[1], offset[2]];
    measuredLength += Math.hypot(...point.map((v, j) => v - previous[j]));
    previous = point;
    close(Math.hypot(...normal), 1);
    close(normal[0], Math.sin(a) * 0.6);
    close(normal[1], Math.cos(a));
    close(normal[2], Math.sin(a) * 0.8);
  }
  close(measuredLength, bladeHeight, 2e-6);
  const before = grassBendReference(1, along, 0.02 - 1e-8, up);
  const after = grassBendReference(1, along, 0.02, up);
  before.offset.forEach((v, i) => close(v, after.offset[i], 1e-8));
  const maxBend = grassBendReference(1, along, Math.PI / 2, up);
  assert.ok(Math.hypot(maxBend.offset[0], maxBend.offset[2]) <= GRASS_REACH);
  assert.deepEqual(grassBendReference(1, [0, 0], 1, up), { offset: [0, 0, 0], normal: [0, 1, 0] });
});

test('the grass arc is continuous across the float32 switch and follows the analytic slope', () => {
  const f = Math.fround;
  const cutoff = f(0.02), below = cutoff - 2 ** -29;
  // Round each WGSL arithmetic operation, including trig results, to f32.
  function arcF32(a: number) {
    const squared = f(a * a);
    if (a < cutoff) return [f(a * f(0.5 - f(squared / 24))), f(1 - f(squared / 6))];
    const halfSine = f(Math.sin(f(a * 0.5)));
    return [f(f(f(2 * halfSine) * halfSine) / a), f(f(Math.sin(a)) / a)];
  }
  const left = arcF32(below), right = arcF32(cutoff);
  close(left[0], right[0], 4e-9);
  close(left[1], right[1], 8e-8);
  // Compare one-sided secant slopes independently to the exact circular arc.
  const exact = (a: number) => [(2 * Math.sin(a / 2) ** 2) / a, Math.sin(a) / a];
  for (const [a, b] of [[f(cutoff - 0.001), below], [cutoff, f(cutoff + 0.001)]]) {
    for (const [i, tolerance] of [4e-6, 8e-5].entries()) {
      close((arcF32(b)[i] - arcF32(a)[i]) / (b - a), (exact(b)[i] - exact(a)[i]) / (b - a), tolerance);
    }
    for (const angle of [a, b]) {
      const { offset } = grassBendReference(1, [1, 0], angle, up);
      close(offset[0], arcF32(angle)[0], 4e-9);
      close(offset[1] + 1, arcF32(angle)[1], 8e-8);
    }
  }
});

test('tree offset is root-anchored with quadratic lean and matching pivot and ray-space translation', () => {
  const treeHeight = 18, pivotHeight = 12, windAtTrunk = [0.6, 0.8] as const;
  treeBendReference(0, treeHeight, windAtTrunk).forEach(v => close(v, 0));
  const [x, y, z] = treeBendReference(pivotHeight, treeHeight, windAtTrunk);
  const reach = 0.6 + 0.1 * treeHeight;
  close(Math.hypot(x, z), reach * (pivotHeight / treeHeight) ** 2);
  close(y, -0.5 * (x * x + z * z) / pivotHeight);
  close(treeBendReference(6, treeHeight, windAtTrunk)[0], x / 4);
  const [tipX, , tipZ] = treeBendReference(treeHeight, treeHeight, [6, 8]);
  close(Math.hypot(tipX, tipZ), reach);
  const pivot = [41, 14, -29], camera = [55, 10, -8];
  for (const [i, offset] of [x, y, z].entries()) {
    close(camera[i] - (pivot[i] + offset), (camera[i] - offset) - pivot[i]);
  }
});

function assertUniformDerivatives(name: string, source: string) {
  const scopes: boolean[] = [];
  let conditional = false;
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  for (const [token] of code.matchAll(/\b(?:if|else|switch)\b|\b(?:dpdx|dpdy|fwidth)(?:Fine|Coarse)?\s*\(|[{}]/g)) {
    if (token === 'if' || token === 'else' || token === 'switch') conditional = true;
    else if (token === '{') { scopes.push(conditional); conditional = false; }
    else if (token === '}') scopes.pop();
    else assert.equal(conditional || scopes.some(Boolean), false, `${name}: ${token} inside a branch`);
  }
}

test('Three r186 WGSLNodeBuilder generates the MIT surface fixtures with zero extra samplers in either stage', async t => {
  assert.equal(T.REVISION, '186');
  const builder = createShaderBuilder();
  const geometry = new T.PlaneGeometry();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const material = new T.MeshBasicNodeMaterial();
  const mesh = new T.Mesh(geometry, material);
  const stamp = new T.DataTexture(new Uint8Array(STAMP_SIZE ** 2), STAMP_SIZE, STAMP_SIZE, T.RedFormat);
  t.after(() => { builder.dispose(); geometry.dispose(); material.dispose(); stamp.dispose(); });
  const shaders: { name: string; shader: BuiltShader }[] = [];

  const build = (name: string, fragmentTextures = 0) => {
    const shader = builder.build(mesh, scene, camera);
    assert.match(shader.vertex, /@vertex/);
    assert.match(shader.fragment, /@fragment/);
    assert.deepEqual(reservedNames(shader.vertex), [], name);
    assert.deepEqual(reservedNames(shader.fragment), [], name);
    assert.deepEqual(stageBindings(shader.vertex), { samplers: 0, textures: 0 }, name);
    assert.deepEqual(stageBindings(shader.fragment), { samplers: 0, textures: fragmentTextures }, name);
    assert.doesNotMatch(shader.fragment + shader.vertex, /\b(?:NaN|undefined)\b/, name);
    assertUniformDerivatives(`${name} vertex`, shader.vertex);
    assertUniformDerivatives(`${name} fragment`, shader.fragment);
    shaders.push({ name, shader });
    return shader;
  };

  // Exercise both the default view-space Z and an explicit displaced depth, plus extreme finite normal.
  material.fragmentNode = vec4(vec3(tslSpecularAA(normalWorld, float(0.23)),
    tslSpecularAA(vec3(0), float(0.31), positionView.z.add(0.1), vec3(0, 0, 1)),
    tslSpecularAA(vec3(1e20, 0, 0), float(0.25), positionView.z, vec3(0, 1, 0))), 1);
  const spec = build('specular AA');
  assert.match(spec.fragment, /dpdx\(/);
  assert.match(spec.fragment, /dpdy\(/);
  assert.match(spec.fragment, /fwidth\(/);
  const safeNormal = /bitcast<vec3<u32>>\(n\)[\s\S]*?0x7f800000u[\s\S]*?bitcast<vec3<u32>>\(surfaceNormal\)[\s\S]*?0x7f800000u[\s\S]*?return normalize\(chosen\);/;
  assert.match(spec.fragment, safeNormal);
  assert.match(spec.fragment, /envSafeSurfaceNormal\([^;]*vec3<f32>\( 0\.0?, 0\.0?, 0\.0? \)/);
  assert.ok(spec.fragment.lastIndexOf('envSafeSurfaceNormal(') < spec.fragment.lastIndexOf('dpdy('));
  assert.doesNotMatch(spec.vertex, /\b(?:dpdx|dpdy|fwidth)\(/);

  const weather = positionWorld.x.fract();
  const wetness = tslCapillaryWetness(positionWorld.y, tslPorosity(float(0.85), float(0)), weather, float(0.65));
  const wet = tslWetMaterial({
    albedo: vec3(0.36, 0.16, 0.05), normal: normalWorld, surfaceNormal: vec3(0, 1, 0),
    roughness: float(0.85), metallic: float(0), wetness, submerged: positionWorld.y.lessThan(0).toFloat(),
  });
  const cancellingWet = tslWetMaterial({
    albedo: vec3(...drySoil.albedo), normal: vec3(...opposing), surfaceNormal: vec3(...up),
    roughness: float(0.2), metallic: float(1), wetness: float(0.5), submerged: float(0),
  });
  material.fragmentNode = vec4(wet.albedo.add(wet.normal).add(cancellingWet.normal), wet.roughness.add(wet.pores).add(wet.film));
  const wetWGSL = build('wetness');
  assert.match(wetWGSL.fragment, /pow\(/);
  assert.match(wetWGSL.fragment, /smoothstep\(/);
  assert.match(wetWGSL.fragment, safeNormal);

  material.fragmentNode = vec4(textureLoad(stamp, ivec2(0)).r);
  build('E1 stamp alone', 1);
  const mud = tslContactMud({
    stamp: texture(stamp), rect: vec4(0, 0, 1 / STAMP_SPAN, 1), worldXZ: positionWorld.xz, surfaceNormal: vec3(0),
    albedo: vec3(0.36, 0.16, 0.05), roughness: float(0.85), cavity: float(1), wetness, rain: weather, silt: vec3(0.25, 0.12, 0.05),
  });
  material.fragmentNode = vec4(mud.albedo.add(mud.normal), mud.roughness.add(mud.cavity).add(mud.wetness));
  const mudWGSL = build('contact mud using the E1 stamp', 1);
  assert.match(mudWGSL.fragment, /textureLoad\(/);
  assert.match(mudWGSL.fragment, /envMudCrackPlate\(/);
  assert.match(mudWGSL.fragment, safeNormal);
  assert.match(mudWGSL.fragment, /let terrainNormal = envSafeSurfaceNormal\(surfaceNormal, vec3f\(0.0, 1.0, 0.0\)\);/);
  assert.match(mudWGSL.fragment, /envSafeSurfaceNormal\(perturbed, terrainNormal\)/);
  assert.doesNotMatch(mudWGSL.fragment, /textureSample\w*\(/);

  const grass = tslGrassBend(positionGeometry.y, vec2(0.6, 0.8), positionGeometry.y.mul(0.7), normalLocal);
  const tree = tslTreeBend(positionGeometry.y, float(18), vec2(0.6, 0.8));
  material.positionNode = positionGeometry.add(grass.offset).add(tree);
  material.fragmentNode = vec4(varying(grass.normal), 1);
  const wind = build('wind bend');
  assert.match(wind.vertex, /envGrassArc\(/);
  assert.match(wind.vertex, /let halfSine = sin\(a \* 0\.5\);\s*outward = \(2\.0 \* halfSine \* halfSine\) \/ a;/);
  assert.match(wind.vertex, /envTreeBend\(/);

  await t.test('Naga validates all ten emitted WGSL stages', t => {
    const version = spawnSync('naga', ['--version'], { encoding: 'utf8', timeout: 15_000 });
    const error = version.error;
    if (error && 'code' in error && error.code === 'ENOENT') return t.skip('naga CLI is absent from PATH');
    assert.ifError(error);
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), '30.0.2');
    assert.equal(shaders.length, 5);

    const dir = mkdtempSync(join(tmpdir(), 'chimpbench-mit-wgsl-'));
    try {
      let validated = 0;
      const failures: string[] = [];
      for (const { name, shader } of shaders) {
        for (const stage of ['vertex', 'fragment'] as const) {
          const path = join(dir, `${name}-${stage}.wgsl`);
          writeFileSync(path, shader[stage]);
          const result = spawnSync('naga', [path], { encoding: 'utf8', timeout: 15_000 });
          if (result.status === 0) validated++;
          else failures.push(`${name} ${stage}: ${result.error?.message ?? (result.stderr || result.stdout || result.signal || result.status)}`);
        }
      }
      assert.equal(failures.length, 0, failures.join('\n'));
      assert.equal(validated, 10);
      t.diagnostic('Naga 30.0.2 validated 10/10 stages');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
