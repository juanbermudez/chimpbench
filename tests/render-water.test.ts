import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createWorld } from '../src/simulation';
import { Owner, WATER_LEVEL, createSharedUniforms } from '../src/render/env/shared';
import { POOL_BANK_M, POOL_HOLLOW_M, buildFieldRiver, buildFieldTrails, createTerrain, type Terrain, type TerrainKit } from '../src/render/env/terrain';
import { createOccluderTable } from '../src/render/env/occluders';
import { createCuller, createGrid } from '../src/render/env/cells';
import { createWater } from '../src/render/env/water';
import type { World } from '../src/types';

// Stage W14: the field map's pools. The simulation places most of the field map's water sites in the forest, off the
// stream ("pools and tree holes"), and the renderer drew only the stream, so three drinks in four were drunk from a
// dry trail. Each site off the stream is now hollowed into the window's ground and its surface drawn by the water mesh.

const uniforms = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
// The materials and props kit stands in for the real one (which draws its textures on a canvas): none of it is read here.
const kit = (): TerrainKit => ({ groundMaterial: new THREE.MeshStandardMaterial(), farMaterial: new THREE.MeshStandardMaterial(), rockGeometry: new THREE.IcosahedronGeometry(1, 1), rockMaterial: new THREE.MeshStandardMaterial(), logGeometry: new THREE.CylinderGeometry(1, 1, 1), logMaterial: new THREE.MeshStandardMaterial() });
const field = createWorld(48, { profile: 'field' });
const fieldRiver = buildFieldRiver(field), fieldTrails = buildFieldTrails(field);
function windowAt(world: World, x: number, z: number): Terrain {
  const origin: [number, number] = [Math.round(x), Math.round(z)];
  const opts = world === field ? { origin, kit: kit(), field: { river: fieldRiver.river, crossings: fieldRiver.crossings, trails: fieldTrails, trees: [], seed: world.seed } } : { kit: kit() };
  return createTerrain(world, uniforms, new Owner(), createOccluderTable(), createCuller(createGrid(160, 16, origin[0], origin[1])), opts);
}
const offStream = (t: Terrain, x: number, z: number) => t.riverDistance(x, z) >= t.river.width + POOL_BANK_M;

test('a water site off the stream is a pool hollowed into the ground, with dry ground round it', () => {
  const site = field.water.find(w => w.id === 200036)!;
  const t = windowAt(field, site.position[0], site.position[2]);
  assert.ok(offStream(t, site.position[0], site.position[2]));
  const p = t.pools.find(q => q.x === site.position[0] && q.z === site.position[2]);
  assert.ok(p, 'the site has a pool');
  assert.ok(p.r > 1.2 && p.r < 2.6, `open water about three metres across (radius ${p.r.toFixed(2)})`);
  assert.ok(t.height(p.x, p.z) < p.level - 0.2, 'water a few tens of centimetres deep in the middle');
  for (let k = 0; k < 8; k++) {
    const a = k * Math.PI / 4, ux = Math.cos(a), uz = Math.sin(a);
    // Below the surface out to the drawn water's edge (so its round outline is the disc's, not the height grid's)...
    assert.ok(t.height(p.x + ux * p.r, p.z + uz * p.r) < p.level, 'the hollow is wider than the open water');
    // ...and the rim above it all round.
    assert.ok(t.height(p.x + ux * (p.r + POOL_HOLLOW_M + 0.5), p.z + uz * (p.r + POOL_HOLLOW_M + 0.5)) > p.level, 'the rim stands above the water all round');
  }
  assert.ok(t.walkable(p.x, p.z) >= p.level - 0.2 - 1e-9, 'a body crossing it wades at most 20 cm deep');
  assert.ok(t.poolDistance(p.x, p.z) < 0 && t.poolDistance(p.x + p.r + 3, p.z) > 2.9);
  // A drinker the simulation puts a metre from the site (inside the pool) is given the rim nearest it and faces in.
  const out = new THREE.Vector3(), into = new THREE.Vector3();
  assert.equal(t.waterEdge(p.x + 1, p.z, out, into), true);
  assert.ok(Math.abs(Math.hypot(out.x - p.x, out.z - p.z) - p.r * 0.9) < 1e-6 && out.x > p.x, 'its edge, on its side');
  assert.equal(out.y, p.level);
  assert.ok(into.x < -0.99, 'facing into the pool');
});

test('the water mesh draws each pool at its own surface, facing the sky; the stream keeps its level', () => {
  const site = field.water.find(w => w.id === 200036)!;
  const t = windowAt(field, site.position[0], site.position[2]);
  const w = createWater(t, uniforms, new Owner(), true, 164);
  const g = w.mesh.geometry, P = g.attributes.position.array as Float32Array, L = g.attributes.aLevel.array as Float32Array, I = g.index!.array;
  const p = t.pools[0], n = P.length / 3;
  let disc = 0;
  for (let i = 0; i < n; i++) {
    if (Math.hypot(P[i * 3] - p.x, P[i * 3 + 2] - p.z) <= p.r + 0.1) { disc++; assert.equal(P[i * 3 + 1], L[i]); assert.ok(Math.abs(L[i] - p.level) < 1e-5); }
    else assert.equal(L[i], WATER_LEVEL, 'the stream ribbon at the stream level');
  }
  assert.ok(disc >= 13, `the pool's disc (${disc} vertices)`);
  // Every triangle of the disc faces up.
  for (let q = 0; q < I.length; q += 3) {
    const [a, b, c] = [I[q], I[q + 1], I[q + 2]];
    if (Math.hypot(P[a * 3] - p.x, P[a * 3 + 2] - p.z) > p.r + 0.1) continue;
    const ux = P[b * 3] - P[a * 3], uz = P[b * 3 + 2] - P[a * 3 + 2], vx = P[c * 3] - P[a * 3], vz = P[c * 3 + 2] - P[a * 3 + 2];
    assert.ok(uz * vx - ux * vz > 0, 'normal up');
  }
});

test('a site on the stream bank has no pool, and the 160 m map has none', () => {
  const bank = field.water.find(w => { const t = windowAt(field, w.position[0], w.position[2]); return !offStream(t, w.position[0], w.position[2]); })!;
  assert.ok(bank, 'the field map has bank sites');
  const t = windowAt(field, bank.position[0], bank.position[2]);
  assert.equal(t.pools.some(p => p.x === bank.position[0] && p.z === bank.position[2]), false);
  const small = createWorld(48);
  const ts = windowAt(small, 0, 0);
  assert.equal(ts.pools.length, 0);
  assert.equal(ts.poolDistance(0, 0), Infinity);
});

import { BIPLANAR_GLSL, RAIN_GLSL, patchMaterial } from '../src/render/env/shared';
import { brokenLogGeometry, createCanopyMaterial, createGroundMaterial } from '../src/render/env/terrain';
import { createOverviewCanopy } from '../src/render/env/overview';
import { createRainAtlas, createWaterSlopes, litterMean, packLeafDetail, packLitterNormals } from '../src/render/env/textures';

function patched(material: THREE.Material) {
  const lib = material instanceof THREE.MeshDepthMaterial ? THREE.ShaderLib.depth : THREE.ShaderLib.standard;
  const uniforms: Record<string, THREE.IUniform> = {};
  const shader = { uniforms, defines: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  Reflect.apply(material.onBeforeCompile, material, [shader, null]);
  return shader;
}

test('water windows borrow one atlas, own independent circular emitters and debug the final current', () => {
  const terrain = windowAt(field, 0, 0), atlas = createRainAtlas(95);
  terrain.rainAtlas = atlas;
  const slopes = terrain.waterSlopes = createWaterSlopes(97);
  let disposed = 0;
  atlas.addEventListener('dispose', () => disposed++);
  slopes.addEventListener('dispose', () => disposed++);
  const owners = [new Owner(), new Owner()];
  const [a, b] = owners.map(owner => createWater(terrain, uniforms, owner, true, 164));
  assert.equal(uniforms.uDebugFlow.value, 0);
  const shaders = [a, b].map(w => {
    const m = w.mesh.material;
    assert.ok(m instanceof THREE.MeshStandardMaterial);
    const shader = patched(m), fs = shader.fragmentShader;
    assert.equal(shader.uniforms.uRainAtlas.value, atlas);
    assert.equal(shader.uniforms.uWaterSlopes.value, slopes);
    assert.equal(fs.match(/texture2D\( uWaterSlopes/g)?.length, 2);
    assert.equal(fs.match(/flowSlope\(lp/g)?.length, 2);
    assert.ok(!fs.includes('flowH(') && fs.includes('fr*t*1.4'));
    assert.ok(fs.includes('isOrthographic ? vec3(viewMatrix') && fs.includes('textureLod(uGround'));
    assert.ok(fs.includes('25.0 / max(Rw.y, 0.15)') && fs.includes('smoothstep(0.0, 16.0, edgeM)'));
    assert.equal(shader.uniforms.uDebugFlow, uniforms.uDebugFlow);
    assert.ok(fs.includes(RAIN_GLSL) && fs.includes('speed / 1.02') && fs.includes('dot(fw,flow) < cos(radians(20.0))'));
    assert.ok(fs.includes('pool ? vec3(0.5,0.5,0.0)') && fs.includes('vec3(1.0,0.0,1.0)'));
    assert.ok(fs.indexOf('envRain(rainUV') < fs.indexOf('age > 2.5') && fs.includes('age * 0.35'));
    assert.ok(fs.indexOf('outgoingLight = turned') > fs.indexOf('vec3 outgoingLight'));
    assert.equal(fs.match(/#include <opaque_fragment>/g)?.length, 1);
    assert.ok(!fs.includes('uCanopyBounce.xyz'));
    const key = m.customProgramCacheKey(), version = m.version;
    assert.match(key, /^env-ws2-v2:.*:mgogo-water-v4$/);
    uniforms.uDebugFlow.value = 1;
    assert.equal(patched(m).fragmentShader, fs);
    assert.equal(m.customProgramCacheKey(), key);
    assert.equal(m.version, version);
    uniforms.uDebugFlow.value = 0;
    return shader;
  });
  for (let i = 0; i < 17; i++) a.ripple(i, 8, 2, i / 10);
  b.ripple(5, 6, 0.5, 1);
  const ar = shaders[0].uniforms.uRipples.value, br = shaders[1].uniforms.uRipples.value;
  assert.equal(ar.length, 16);
  assert.equal(shaders[0].uniforms.uStones.value.length, 24);
  assert.deepEqual(ar[0].toArray(), [16, 8, 1.6, 1]);
  assert.deepEqual(br[0].toArray(), [5, 6, 1, 0.5]);
  assert.equal(br[1].w, 0);
  owners.forEach(o => o.dispose());
  assert.equal(disposed, 0);
  atlas.dispose(); slopes.dispose();
  assert.equal(disposed, 2);
});

test('leaf relief flips once, stays inside cells and erodes coverage twice', () => {
  const size = 16, pixels = new Uint8ClampedArray(size * size * 4);
  const offset = (x: number, y: number) => 4 * (y * size + x);
  for (let y = 0; y < 8; y++) for (let x = 0; x < size; x++) {
    pixels.set([x === 3 || x >= 8 ? 230 : 89, 0, 0, 255], offset(x, y));
  }
  const data = packLeafDetail(pixels, size);
  const at = (x: number, y: number) => [...data.slice(offset(x, y), offset(x, y) + 4)];
  assert.deepEqual(at(3, 3), [128, 128, 0, 0]);
  assert.deepEqual(at(3, 11), [128, 128, 230, 255]);
  assert.deepEqual(at(7, 11), [128, 128, 89, 0]);
  assert.equal(at(6, 11)[3], 128);
  assert.ok(at(2, 11)[0] < 128 && at(4, 11)[0] > 128);
  pixels[offset(3, 4) + 3] = 0;
  const hole = packLeafDetail(pixels, size);
  assert.equal(hole[offset(2, 11)], 128);
  assert.equal(hole[offset(3, 10) + 1], 128);
  const litter = packLitterNormals(pixels, size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const h = (u: number, v: number) => pixels[offset((u + size) % size, (v + size) % size)] / 255;
    const dx = 2.2 * (h(x - 1, y) - h(x + 1, y)), dy = 2.2 * (h(x, y + 1) - h(x, y - 1));
    const len = Math.hypot(dx, dy, 1), j = offset(x, size - 1 - y);
    assert.deepEqual([...litter.slice(j, j + 4)], [...[dx, dy, 1].map(n => Math.floor((n / len * 0.5 + 0.5) * 255)), pixels[offset(x, y)]]);
  }
});

test('ground shares one hex height sample with its normals, keeps wet masks and projects steep surfaces', () => {
  const owner = new Owner(), texture = new THREE.Texture();
  const ground = createGroundMaterial(uniforms, owner, { albedo: texture, normal: texture, mean: new THREE.Vector4() }, texture);
  const fs = patched(ground).fragmentShader;
  assert.match(ground.customProgramCacheKey(), /:mgogo-ground-v5$/);
  const branch = fs.indexOf('if (fine > 0.0)');
  assert.ok(fs.indexOf('gDx = dFdx(vEnvWorld)') < branch && branch < fs.indexOf('gHexSetup(tileUv)'));
  assert.ok(fs.includes('vec4(0.5, 0.5, 1.0, uLitterMean.a)'));
  assert.ok(!fs.slice(fs.indexOf('vec4 gHexSample'), fs.indexOf('void main()')).includes('dFdx'));
  assert.equal(fs.match(/gHexSample\( uLitterN/g)?.length, 1);
  assert.equal(fs.match(/textureGrad\( uLitterN/g)?.length, 2);
  assert.ok(fs.includes('gDx.xz/0.6') && fs.includes('gDy.xz/0.17'));
  assert.ok(fs.includes(BIPLANAR_GLSL) && fs.includes(RAIN_GLSL));
  assert.ok(fs.includes('envSplat(p,vec4(litterH') && fs.includes('if (slopeProj > 0.4)'));
  assert.ok(fs.includes('outgoingLight = vec3(gd.r,gTrail,gPuddle)'));
  assert.ok(fs.indexOf('0.12, gPuddle') < fs.indexOf('roughnessFactor * 0.42'));
  assert.ok(fs.indexOf('vec3( 0.35 )') < fs.indexOf('indirectDiffuse *= envSky'));
  const log = patchMaterial(new THREE.MeshStandardMaterial({ map: texture, normalMap: texture }), uniforms, { log: true, fade: 'wood' });
  const shader = patched(log);
  assert.equal(shader.fragmentShader.match(/envTap\(map,/g)?.length, 2);
  assert.ok(!shader.fragmentShader.includes('#include <map_fragment>') && !shader.fragmentShader.includes('#include <normal_fragment_maps>'));
  assert.ok(shader.fragmentShader.indexOf('dFdx(vLogP)') < shader.fragmentShader.indexOf('envEdgeW'));
  assert.ok(shader.vertexShader.includes('R*(objectNormal/S)'));
  assert.throws(() => patchMaterial(log, uniforms, { log: true, stone: true }));
  assert.throws(() => patchMaterial(log, uniforms, { log: true, bark: true }));
  const stone = patched(patchMaterial(new THREE.MeshStandardMaterial(), uniforms, { stone: true }));
  assert.ok(stone.fragmentShader.includes('envMineral(vEnvNormal') && !stone.fragmentShader.includes('envS2'));
  owner.dispose();
});

function splat(priors: number[], height: number[]) {
  const total = priors.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 1e-6) return [1, 0, 0, 0];
  const p = priors.map(v => Math.max(0, v) / total);
  const s = p.map((v, i) => v + 0.35 * Math.min(1, Math.max(0, height[i])));
  const max = Math.max(...s.filter((_, i) => p[i] > 0));
  const w = p.map((v, i) => v * Math.max(0, s[i] - max + 0.2));
  const sum = w.reduce((a, b) => a + b, 0);
  return sum <= 1e-6 ? p : w.map(v => v / sum);
}

test('height weights are conservative, suppress absent layers and let the raised surface win', () => {
  const zero = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const one = zero.slice(); one[i] = 1;
    assert.deepEqual(splat(one, [1, 1, 1, 1]), one);
  }
  assert.deepEqual(splat(zero, zero), [1, 0, 0, 0]);
  assert.deepEqual(splat([1, 1, 0, 0], [1, 0, 1, 1]), [1, 0, 0, 0]);
  assert.deepEqual(splat([1, 1, 0, 0], [0, 1, 0, 0]), [0, 1, 0, 0]);
  assert.deepEqual(splat([1, 1, 0, 0], [0, 0, 1, 1]), [0.5, 0.5, 0, 0]);
  for (let i = 1; i < 2000; i++) {
    const w = splat(zero.map((_, j) => Math.sin(i * (j + 1))), zero.map((_, j) => Math.cos(i + j)));
    assert.ok(w.every(x => x >= 0 && Number.isFinite(x)));
    assert.ok(Math.abs(w.reduce((a, b) => a + b) - 1) < 1e-6);
  }
});

test('biplanar final colour is continuous at unit-normal ties including the neutral diagonal', () => {
  const signal = (normal: THREE.Vector3) => {
    const a = normal.clone().normalize().toArray().map(Math.abs);
    const [i, j] = [0, 1, 2].sort((x, y) => a[y] - a[x]);
    const scores = [i, j].map(k => (Math.max(0, a[k] - Math.sqrt(1 / 3)) / (1 - Math.sqrt(1 / 3))) ** 2);
    const sum = scores[0] + scores[1], w = scores.map(v => sum > 1e-10 ? v / sum : 0.5);
    assert.ok(Math.abs(w[0] + w[1] - 1) < 1e-10);
    const c = [0, 0.4, 1];
    return THREE.MathUtils.lerp(0.5, c[i] * w[0] + c[j] * w[1], THREE.MathUtils.smoothstep(sum, 1e-8, 0.0025));
  };
  assert.equal(signal(new THREE.Vector3(1, 1, 1)), 0.5);
  for (const axis of [0, 1, 2]) for (const sign of [-1, 1]) {
    const n = new THREE.Vector3().setComponent(axis, sign);
    assert.equal(signal(n), [0, 0.4, 1][axis]);
    for (const v of [0, 0.5, 0.99999, 1, 1.00001, 1.02, 2]) {
      const fixture = new THREE.Vector3(0.001, 0.001, 0.001).setComponent(axis, sign * v * 0.001).normalize();
      const d = n.clone().setComponent(axis, 0).setComponent((axis + 1) % 3, 1e-6);
      assert.ok(Math.abs(signal(fixture.clone().add(d)) - signal(fixture.clone().sub(d))) < 0.002);
    }
  }
  for (const [slope, k] of [[0.4, 0], [0.45, 0.5], [0.5, 1]]) assert.ok(Math.abs(THREE.MathUtils.smoothstep(slope, 0.4, 0.5) - k) < 1e-8);
  const scale = new THREE.Vector3(12, 0.25, 0.2625), rotation = new THREE.Matrix4().makeRotationY(0.8);
  const matrix = rotation.clone().scale(scale);
  const n = new THREE.Vector3(1, 2, -3);
  const analytic = n.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix));
  const neutral = n.clone().divide(scale).transformDirection(rotation);
  assert.ok(analytic.distanceTo(neutral) < 1e-10);
});

test('only the three field canopies address global fruit texels before discard and tint once before territory', () => {
  const owner = new Owner();
  const materials = [createCanopyMaterial(uniforms, owner), createCanopyMaterial(uniforms, owner, true),
    ...[false, true].map(cap => createOverviewCanopy(owner, uniforms, { value: new THREE.Vector3() }, { value: 0 }, cap))];
  assert.equal(new Set(materials.map(m => m.customProgramCacheKey())).size, 4);
  assert.ok(!patched(materials[0]).fragmentShader.includes('uFieldFruit'));
  for (const m of materials.slice(1)) {
    const s = patched(m), fs = s.fragmentShader;
    assert.equal(s.uniforms.uFieldFruit, uniforms.uFieldFruit);
    assert.equal(s.uniforms.uFieldFruitParams, uniforms.uFieldFruit.params);
    assert.equal(fs.match(/textureGrad\(uFieldFruit/g)?.length, 1);
    assert.ok(fs.includes('ffUV = vEnvWorld.xz * uFieldFruitParams.x + 0.5'));
    assert.ok(fs.includes('isOrthographic && uFieldFruitParams.y > 0.0'));
    assert.ok(fs.includes('strength*ff.rgb') && !fs.includes('strength*ff.rgb*ff.a'));
    if (fs.includes('uHole')) {
      assert.ok(fs.indexOf('dFdx(ffUV)') < fs.indexOf('discard;'));
      assert.ok(fs.indexOf('strength*ff.rgb') < fs.indexOf('vec3 ovEdge'));
    }
  }
  assert.equal(materials[3].depthWrite, false);
  assert.equal(materials[3].transparent, true);
  const bytes = (n: number) => 4 * (4 * n * n - 1) / 3;
  assert.deepEqual([1024, 256, 512].map(bytes), [5592404, 349524, 1398100]);
  assert.equal(bytes(1024) + bytes(256), 5941928);
  assert.equal(bytes(1024) + bytes(256) + bytes(512), 7340028);
  owner.dispose();
});

test('turning, widening ford has a common UV gradient on both sides of its diagonal', () => {
  const owner = new Owner(), t = windowAt(field, 0, 0);
  const river = { points: [new THREE.Vector3(7,0,3), new THREE.Vector3(11,0,4)],
    tangents: [new THREE.Vector3(1,0,0), new THREE.Vector3(0.96,0,0.28)], lengths: [12,16], halfWidth: [1,3], width: 1 };
  const w = createWater({ ...t, pools: [], river }, uniforms, owner);
  const { attributes: a, index } = w.mesh.geometry;
  const point = (i: number) => new THREE.Vector2(a.position.getX(i), a.position.getZ(i));
  const mid = point(1).lerp(point(2), 0.5);
  const uv = (triangle: number, p: THREE.Vector2) => {
    const i = index!.getX(triangle * 3 + 2);
    const rowData = (attr: typeof a.aPrev) => new THREE.Vector4(attr.getX(i), attr.getY(i), attr.getZ(i), attr.getW(i));
    const start = rowData(a.aPrev), end = rowData(a.aFrame);
    const d = (v: THREE.Vector4) => (p.x - v.x) * v.z + (p.y - v.y) * v.w;
    const f = d(start) / (d(start) - d(end));
    const row = start.lerp(end, f);
    return new THREE.Vector2(((p.y-row.y)*row.z - (p.x-row.x)*row.w) / Math.hypot(row.z,row.w),
      THREE.MathUtils.lerp(a.aSpan.getX(i), a.aSpan.getY(i), f));
  };
  for (const axis of [new THREE.Vector2(1,0), new THREE.Vector2(0,1)]) {
    const e = 1e-5;
    const first = uv(0, mid).sub(uv(0, mid.clone().addScaledVector(axis,-e))).divideScalar(e);
    const second = uv(1, mid.clone().addScaledVector(axis,e)).sub(uv(1, mid)).divideScalar(e);
    assert.ok(first.distanceTo(second) < 1e-5);
  }
  for (const i of [0,1,2,3]) {
    const expected = new THREE.Vector2((i % 2 ? 1 : -1) * (i < 2 ? 3.2 : 5.2), i < 2 ? 12 : 16);
    assert.ok(uv(i < 2 ? 0 : 1, point(i)).distanceTo(expected) < 1e-6);
  }
  const shader = patched(w.mesh.material as THREE.Material).fragmentShader;
  assert.ok(shader.includes('flat in vec4 vFrame, vPrev, vSpan') && shader.includes('float across = lp.x'));
  owner.dispose();
});

test('both packed slope fields wrap like interior samples and have no net flow bias', () => {
  const slopes = createWaterSlopes(97);
  assert.equal(slopes.wrapS, THREE.RepeatWrapping);
  assert.equal(slopes.wrapT, THREE.RepeatWrapping);
  assert.equal(slopes.minFilter, THREE.LinearMipmapLinearFilter);
  const { width: w, data } = slopes.image;
  assert.ok(data);
  for (let c = 0; c < 4; c++) {
    const at = (x: number, y: number) => data[4 * ((y % w) * w + x % w) + c] - 128;
    let sum = 0, energy = 0, interior = 0, seam = 0;
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
      const v = at(x,y);
      sum += v; energy += v*v;
      const dx = Math.abs(v - at(x+1,y)), dy = Math.abs(v - at(x,y+1));
      interior += dx + dy;
      if (x === w-1) seam += dx;
      if (y === w-1) seam += dy;
    }
    assert.ok(energy > w*w && Math.abs(sum) < 0.05*w*w);
    assert.ok(seam * w < interior * 1.6 && seam * w > interior * 0.4);
  }
  slopes.dispose();
});

test('far litter uses the linear-light colour mean and independent packed height', () => {
  const mean = litterMean(new Uint8ClampedArray([0,128,255,255, 255,128,0,255]), new Uint8Array([0,0,255,25, 22,20,220,75]));
  assert.ok(Math.abs(mean.y - 0.21586) < 1e-5);
  assert.deepEqual([mean.x, mean.z, mean.w], [0.5, 0.5, 50/255]);
});

test('both log ends have twelve distinct breaks, recessed cores and no open edges', () => {
  const g = brokenLogGeometry(48), p = g.attributes.position;
  const edges = new Map<string,number>();
  for (let i = 0; i < g.index!.count; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = g.index!.getX(i+k), b = g.index!.getX(i+(k+1)%3);
      const key = [Math.min(a,b), Math.max(a,b)].join(',');
      edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
    }
  }
  assert.ok([...edges.values()].every(n => n === 0));
  for (const sign of [-1, 1]) {
    const rim = new Set<number>();
    let core = 0;
    for (let i = 0; i < p.count; i++) {
      const x = sign*p.getX(i), r = Math.hypot(p.getY(i), p.getZ(i));
      if (x > 0.45 && r > 0.8) rim.add(x);
      if (x > 0.30 && x < 0.40 && r < 0.2) core++;
    }
    assert.equal(rim.size, 12);
    assert.equal(core, 1);
  }
  g.dispose();
});

test('only ford water refracts with RGB extinction and the nearest existing stone', () => {
  const owner = new Owner(), terrain = windowAt(createWorld(48),0,0);
  const before = terrain.fordStones.map((_,i,a) => terrain.walkable(a[i-i%3],a[i-i%3+1]));
  assert.ok(before.length > 0);
  const water = createWater(terrain,uniforms,owner);
  const fs = patched(water.mesh.material as THREE.Material).fragmentShader;
  const simple = fs.indexOf('float Tr = exp( - 2.4 * path )');
  const gate = fs.indexOf('sd < 1.45 && length(vFlow) > 0.5 && wDepth > 0.0');
  const hit = fs.indexOf('refract(-Vw,wN,0.7502)');
  assert.ok(simple !== -1 && simple < gate && gate < hit);
  assert.ok(fs.includes('textureLod(uHeight,(hit-uOrigin') && fs.includes('length(hit-closestStone.xy)'));
  assert.ok(fs.includes('exp(-vec3(2.25,2.75,4.1)*(depth/down))'));
  assert.equal(fs.match(/i >= uStoneCount/g)?.length,1);
  assert.deepEqual(terrain.fordStones.map((_,i,a) => terrain.walkable(a[i-i%3],a[i-i%3+1])),before);
  owner.dispose();
});

test('wet ground reflects filtered canopy through broken margins and stones retain the waterline belt', () => {
  const t = new THREE.Texture(), owner = new Owner();
  const ground = createGroundMaterial(uniforms,owner,{ albedo:t, normal:t, mean:new THREE.Vector4() },t);
  const fs = patched(ground).fragmentShader;
  assert.ok(fs.includes('wetEdge') && fs.includes('gPuddle > 0.5') && fs.includes('textureLod(uGround,q/'));
  const stone = patched(patchMaterial(new THREE.MeshStandardMaterial(),uniforms,{ stone:true, moss:0.3 })).fragmentShader;
  assert.ok(stone.includes('float crack') && stone.includes('float belt = stoneWet') && stone.includes('clamp(0.42+(stoneH-0.5)*0.14-(stoneTone-0.5)*0.08,0.36,0.5),stoneWet'));
  assert.ok(!stone.includes('0.35,stoneWet'));
  owner.dispose();
});

import { FIELD_GROUND_HALF } from '../src/render/env/terrain';
import { installAtmosphere } from '../src/render/env/shared';

test('broken log ends shade as split heartwood, shed moss and splinter between 0.45 and 0.5', () => {
  const t = new THREE.Texture();
  const fs = patched(patchMaterial(new THREE.MeshStandardMaterial({ map: t, normalMap: t }), uniforms, { log: true, moss: 0.55, fade: 'wood' })).fragmentShader;
  assert.ok(fs.includes('smoothstep(0.5, 0.85, abs(logN.x))'));
  assert.ok(fs.includes('fract(hw)') && fs.includes('fwidth(hw)'));
  assert.ok(fs.includes('envMoss *= 1.0 - 0.85 * logHeart') && fs.includes('(1.0-0.75*logHeart)'));
  assert.equal(fs.match(/envTap\(map,/g)?.length, 2);
  const g = brokenLogGeometry(48), p = g.attributes.position;
  const rim = [] as number[];
  for (let i = 0; i < p.count; i++) if (p.getX(i) > 0.45 && Math.hypot(p.getY(i), p.getZ(i)) > 0.8) rim.push(p.getX(i));
  assert.ok(rim.every(x => x < 0.5) && rim.some(x => x < 0.474) && rim.some(x => x >= 0.474));
  g.dispose();
});

test('ground reads one ground texel and one height texel for its colour, AO, puddle specular and caustics', () => {
  const t = new THREE.Texture(), owner = new Owner();
  const s = patched(createGroundMaterial(uniforms, owner, { albedo: t, normal: t, mean: new THREE.Vector4() }, t));
  const main = s.fragmentShader.slice(s.fragmentShader.indexOf('void main()'));
  assert.equal(main.match(/texture2D\( uGround/g)?.length, 1);
  assert.equal(main.match(/texture2D\( uHeight/g)?.length, 1);
  assert.ok(!main.includes('envSkyVisibility('));
  assert.equal(main.match(/envSkyShared\(/g)?.length, 2);
  assert.ok(main.includes('mix( 1.0, envSky, max( gPuddle, uWet ) )'));
  assert.ok(s.vertexShader.includes('vGroundAO = aGroundAO') && main.includes('max(contactK, 0.3*gRootK)'));
  assert.ok(main.includes('float feather =') && main.includes('- feather - encroach'));
  owner.dispose();
});

test('contact occlusion is baked per ground vertex round trees and fades out at a field window edge', () => {
  const tree = (id: number, x: number, z: number) => ({ id, species: 'Celtis', common: '', position: [x, 0, z], height: 24, canopy: 6, fruit: 0, maxFruit: 0 }) as World['trees'][number];
  const edge = FIELD_GROUND_HALF - 1.5;
  const t = createTerrain(field, uniforms, new Owner(), createOccluderTable(), createCuller(createGrid(160, 16, 0, 0)),
    { origin: [0, 0], kit: kit(), field: { river: fieldRiver.river, crossings: fieldRiver.crossings, trails: fieldTrails, trees: [tree(1, 20, 20), tree(2, edge, 0)], seed: field.seed } });
  const ground = t.group.getObjectByName('ground') as THREE.Mesh, floor = t.group.getObjectByName('far-ground') as THREE.Mesh;
  const ao = ground.geometry.getAttribute('aGroundAO'), pos = ground.geometry.getAttribute('position');
  assert.equal(ao.count, pos.count);
  const at = (x: number, z: number) => { for (let i = 0; i < pos.count; i++) if (pos.getX(i) === x && pos.getZ(i) === z) return ao.getX(i); return NaN; };
  assert.ok(at(21, 20) > 0.4 && at(21, 20) <= 0.65, `root contact ${at(21, 20)}`);
  assert.equal(at(20, 40), 0);
  assert.ok(at(FIELD_GROUND_HALF, 0) === 0 && at(Math.floor(edge), 0) < 0.15);
  for (let i = 0; i < ao.count; i++) assert.ok(ao.getX(i) >= 0 && ao.getX(i) <= 0.65);
  const zeros = floor.geometry.getAttribute('aGroundAO');
  assert.equal(zeros.count, floor.geometry.getAttribute('position').count);
  assert.ok((zeros.array as Float32Array).every(v => v === 0));
});

test('ground-level surfaces mist by height above the terrain in the vertex stage; crowns and samplers unchanged', () => {
  installAtmosphere();
  const fog = THREE.ShaderChunk.fog_fragment;
  assert.ok(fog.includes('fogY = vFogMistY') && fog.includes('exp( - max( fogY - 0.2, 0.0 ) * 0.42 )'));
  assert.ok(fog.indexOf('fogY = vFogMistY') < fog.indexOf('#ifdef MGOGO_CREATURE'));
  assert.ok(THREE.ShaderChunk.fog_vertex.includes('vFogMistY = envMistY( vFogWorld )'));
  const t = new THREE.Texture(), owner = new Owner();
  const s = patched(createGroundMaterial(uniforms, owner, { albedo: t, normal: t, mean: new THREE.Vector4() }, t));
  assert.ok('ENV_MIST_HEIGHT' in s.defines);
  assert.equal(s.uniforms.uEnvMistHeight, uniforms.uHeight);
  assert.equal(s.uniforms.uEnvMistOrigin, uniforms.uOrigin);
  assert.ok(s.vertexShader.includes('smoothstep( 0.0, 12.0, margin )'));
  assert.ok(!s.fragmentShader.includes('uEnvMistHeight'));
  const crown = patched(patchMaterial(new THREE.MeshStandardMaterial(), uniforms, { foliage: true, wind: 'crown' }));
  assert.ok(!('ENV_MIST_HEIGHT' in crown.defines));
  const depth = patched(patchMaterial(new THREE.MeshDepthMaterial(), uniforms, { stone: true }));
  assert.ok(!('ENV_MIST_HEIGHT' in depth.defines));
  owner.dispose();
});

test('stream collars break up in the wake, daylight margins break up from above and a meandering current carries contrast', () => {
  const owner = new Owner(), terrain = windowAt(createWorld(48), 0, 0);
  const fs = patched(createWater(terrain, uniforms, owner).mesh.material as THREE.Material).fragmentShader;
  assert.ok(fs.includes('collar *= mix( 1.0, smoothstep( 0.48, 0.74, collarN ), downK )'));
  assert.ok(fs.includes('lap * ( 0.2 + 0.25 * uPersp ) * lapK') && fs.includes('mix( mix( 1.0, 0.35 + 0.65 * wBreak, dayMix ), 1.0, uPersp )'));
  assert.ok(fs.includes('max( uKeyDir.y, 0.2 ) * mix( 1.0, 0.3 + 0.4 * wBreak, dayMix )'));
  assert.ok(fs.includes('abs( across - shift )') && fs.includes('step( 0.5, length( vFlow ) )'));
  assert.ok(fs.indexOf('path *= 1.0 + 4.0 * cutBank') < fs.indexOf('float Tr = exp( - 2.4 * path )'));
  assert.ok(fs.includes('( 1.0 - uPersp ) * dayMix * step( 0.5, length( vFlow ) )'));
  owner.dispose();
});

test('the overview fades to a matte survey border only when given the map size and while the overview shows', () => {
  const owner = new Owner(), u = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  assert.equal(u.uOverviewWeight.value, 0);
  const bordered = patched(createOverviewCanopy(owner, u, { value: new THREE.Vector3() }, { value: 1 }, false, 4096));
  const plain = patched(createOverviewCanopy(owner, u, { value: new THREE.Vector3() }, { value: 1 }, false));
  assert.equal(bordered.uniforms.uMapHalf.value, 4096);
  assert.equal(plain.uniforms.uMapHalf.value, 0);
  // One lit matte (sky.ts lights OVERVIEW_MATTE into uOverviewMatte), mixed last: after range emission and local fog.
  assert.equal(bordered.uniforms.uMatte, u.uOverviewMatte);
  assert.ok(!bordered.fragmentShader.includes('diffuseColor.rgb = mix( diffuseColor.rgb, uMatte, ovMatte )'), 'no albedo-space matte');
  const fogAt = bordered.fragmentShader.indexOf('#include <fog_fragment>'), matteAt = bordered.fragmentShader.indexOf('gl_FragColor.rgb = mix( gl_FragColor.rgb, uMatte, ovMatte );');
  assert.ok(fogAt > 0 && matteAt > fogAt && matteAt > bordered.fragmentShader.indexOf('totalEmissiveRadiance += ovEdge * uOverviewW;'));
  assert.ok(bordered.fragmentShader.includes('( 1.0 - smoothstep( 0.0, 420.0, ovRim ) ) * uOverviewW'), '420 m desaturation kept');
  assert.ok(bordered.fragmentShader.includes('uMapHalf > 0.0 ? ( 1.0 - smoothstep( 0.0, 140.0, ovRim ) ) * uOverviewW : 0.0'));
  owner.dispose();
});

// Evaluates the shader's own scalar GLSL statements in JS (smoothstep/mix/step/clamp/max/length on floats).
const GLSL = {
  smoothstep: (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); },
  mix: (a: number, b: number, t: number) => a + (b - a) * t,
  step: (e: number, x: number) => x < e ? 0 : 1,
  clamp: (x: number, a: number, b: number) => Math.min(b, Math.max(a, x)),
  max: Math.max, length: Math.abs,
};
function glslScalar(source: string, name: string, env: Record<string, number>) {
  const m = source.match(new RegExp(`(?:float )?${name} = ([^;]+);`));
  assert.ok(m, `no statement for ${name}`);
  const scope = { ...GLSL, ...env };
  return Function(...Object.keys(scope), `return ${m[1]};`)(...Object.values(scope)) as number;
}

test('a high moon is not day: equal key heights keep the night bed symmetric and its lap whole', () => {
  const owner = new Owner(), terrain = windowAt(createWorld(48), 0, 0);
  const fs = patched(createWater(terrain, uniforms, owner).mesh.material as THREE.Material).fragmentShader;
  assert.equal(uniforms.uSunY.value, 0.5);
  assert.ok(fs.includes('uniform float uSunY;') && fs.includes('float dayMix = smoothstep( 0.05, 0.3, uSunY );'));
  assert.ok(!fs.includes('smoothstep( 0.05, 0.3, uKeyDir.y )'));
  assert.ok(fs.includes('( 1.0 - uPersp ) * dayK * dayMix * ( 1.0 - foam )'));
  const view = (sunY: number) => {
    const env = { uKeyDir: 0.715, uSunY: sunY, uPersp: 0, vFlow: 1, across: 0.8, shift: 0.3, wBreak: 0 };
    const dayMix = glslScalar(fs, 'dayMix', env);
    return { dayMix, cutBank: glslScalar(fs, 'cutBank', { ...env, dayMix }), lapK: glslScalar(fs, 'lapK', { ...env, dayMix }) };
  };
  const sun = view(0.715), moon = view(-0.715);
  assert.deepEqual(moon, { dayMix: 0, cutBank: 0, lapK: 1 });
  assert.equal(sun.dayMix, 1);
  assert.ok(sun.cutBank > 0.9 && Math.abs(sun.lapK - 0.35) < 1e-9);
  owner.dispose();
});

test('wet stone glosses once: rain and the waterline belt share one blend to the mineral floor', () => {
  const fs = patched(patchMaterial(new THREE.MeshStandardMaterial(), uniforms, { stone: true, moss: 0.22, wet: 1 })).fragmentShader;
  const tail = fs.slice(fs.indexOf('#include <roughnessmap_fragment>'));
  assert.ok(!tail.includes('roughnessFactor * 0.42'));
  for (const stoneH of [0.2, 0.5, 0.8]) for (const stoneTone of [0.2, 0.8]) {
    const rough = (stoneWet: number, uWet: number) => {
      const stoneWetK = glslScalar(tail, 'stoneWetK', { stoneWet, uWet });
      return glslScalar(tail, 'roughnessFactor', { roughnessFactor: 0.82, stoneH, stoneTone, stoneWetK });
    };
    const floor = GLSL.clamp(0.42 + (stoneH - 0.5) * 0.14 - (stoneTone - 0.5) * 0.08, 0.36, 0.5);
    assert.equal(rough(0, 0), 0.82);
    for (const [s, w] of [[1, 0], [0, 1], [1, 1]]) {
      const r = rough(s, w);
      assert.ok(Math.abs(r - floor) < 1e-9 && r >= 0.36 && r <= 0.5, `(${s},${w}) → ${r}`);
    }
  }
  const log = patched(patchMaterial(new THREE.MeshStandardMaterial(), uniforms, { log: true, wet: 1 })).fragmentShader;
  assert.ok(log.includes('roughnessFactor * 0.42'));
});

test('log end grain derivatives run in uniform control flow and inward core facets stay warm', () => {
  const t = new THREE.Texture();
  const fs = patched(patchMaterial(new THREE.MeshStandardMaterial({ map: t, normalMap: t }), uniforms, { log: true, moss: 0.55 })).fragmentShader;
  assert.ok(!fs.includes('if (logHeart > 0.0)'));
  assert.ok(fs.includes('float logHeart = max(smoothstep(0.5, 0.85, abs(logN.x)), logInward)'));
  assert.ok(fs.includes('-dot(logN.yz, vLogP.yz / max(hr, 1e-4))'));
});
