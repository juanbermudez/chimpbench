/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createPost, SHAFT_EXTINCTION } from '../src/render/env/post';
import { createSky, SHADOW_REACH_CAP } from '../src/render/env/sky';
import { AIR_THIN_SCALE, MIST_SCALE, RIDGE_RISE, TERRAIN_MIST_GLSL } from '../src/render/env/weather';
import { Owner, WATER_LEVEL, createEnvState, createSharedUniforms, type EnvFrame } from '../src/render/env/shared';

// Wave 2 N: terrain-relative shaft scattering, the reprojected quarter-resolution shaft history and the
// low-sun extrusion diagnostics. No GPU: a renderer that records draws and the uniforms they saw.

type Target = THREE.WebGLRenderTarget;
type Draw = { target: Target | null; material: THREE.ShaderMaterial | null; values: Record<string, unknown> };

function fixture() {
  const camera = new THREE.PerspectiveCamera(42, 1.6, 0.4, 9000);
  const draws: Draw[] = [];
  const recorded = { clones: 0 };
  let target: Target | null = null;
  const gl = { FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 2, checkFramebufferStatus: () => 2 };
  const noop = () => {};
  const renderer = {
    getPixelRatio: () => 2, getDrawingBufferSize: (size: THREE.Vector2) => size.set(2880, 1800),
    getRenderTarget: () => target, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
    setRenderTarget(next: Target | null) { target = next; },
    getContext: () => gl, toneMapping: THREE.NeutralToneMapping, toneMappingExposure: 1, outputColorSpace: THREE.SRGBColorSpace,
    initRenderTarget: noop, initTexture: noop, getClearColor: (c: THREE.Color) => c, getClearAlpha: () => 1,
    setClearColor: noop, setClearAlpha: noop, autoClear: false, clear: noop, async compileAsync() {},
    render(object: THREE.Object3D) {
      const material = object instanceof THREE.Mesh ? object.material as THREE.ShaderMaterial : null;
      const values: Draw['values'] = {};
      for (const [key, { value }] of Object.entries(material?.uniforms ?? {})) {
        if (typeof value === 'number' || value instanceof THREE.Texture) values[key] = value;
        else if (value instanceof THREE.Matrix4) { values[key] = value.clone(); recorded.clones++; }
        if (value instanceof THREE.Texture) assert.notEqual(value, target?.texture, `${key} reads its own destination`);
      }
      draws.push({ material, target, values });
    },
  } as unknown as THREE.WebGLRenderer;
  const post = createPost(renderer, new THREE.Scene(), camera);
  post.setSize(1440, 900, 1);
  post.setQuality('high');
  post.setAoWeight(0);
  const frame: EnvFrame = { camera, env: createEnvState(), mode: 'close', quality: 'high', weatherLayer: true,
    dt: 1 / 60, elapsed: 0, pixelWorld: 0.01, target: new THREE.Vector3() };
  Object.assign(frame.env, { daylight: 1, night: 0, rain: 0, cloud: 0.15 });
  frame.env.sunDir.set(0, 0.15, -1).normalize();
  const key = new THREE.DirectionalLight();
  key.shadow.map = new THREE.WebGLRenderTarget(16, 16);
  key.shadow.map.depthTexture = new THREE.DepthTexture(16, 16);
  key.shadow.map.depthTexture.compareFunction = THREE.LessEqualCompare;
  const terrain = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  const light = { key, sunIntensity: 2, sunColor: new THREE.Color(1, 0.7, 0.4), wetDay: 0, terrain };
  /** One frame: the scene's order (sun rays, then the composer). Returns the resolve draw, if any. */
  const step = (reducedMotion = false) => {
    camera.updateMatrixWorld();
    post.setSunRays(frame, light, reducedMotion);
    draws.length = 0;
    post.render(frame.dt);
    return draws.find(d => 'uHistoryValid' in d.values);
  };
  const march = () => draws.find(d => 'uTaps' in d.values);
  const grade = () => draws.find(d => 'uRayGain' in d.values)!;
  return { post, camera, frame, light, terrain, step, march, grade, draws, recorded };
}

test('the shaft history ping-pongs two quarter-size targets and grade reads the resolve just written', () => {
  const { post, step, march, grade } = fixture();
  const first = step();
  assert.ok(first && post.effects.raysActive);
  assert.equal(first.values.uHistoryValid, 0, 'nothing to reproject on the first ray frame');
  assert.equal(first.values.tCurrent, march()!.target!.texture);
  assert.equal(grade().values.tGodrays, first.target!.texture);
  const second = step()!;
  assert.equal(second.values.uHistoryValid, 1);
  assert.notEqual(second.target, first.target);
  assert.equal(second.values.tHistory, first.target!.texture, 'history is the previous resolve');
  assert.equal(grade().values.tGodrays, second.target!.texture);
  const third = step()!;
  assert.equal(third.target, first.target);
  for (const t of [first.target!, second.target!]) {
    assert.deepEqual([t.width, t.height, t.samples, t.depthBuffer], [360, 225, 0, false]);
    assert.equal(t.texture.type, THREE.HalfFloatType);
    assert.equal(t.texture.format, THREE.RGFormat);
  }
  post.dispose();
});

test('reprojection maps the current view into the previous view-projection', () => {
  const { camera, step } = fixture();
  camera.position.set(0, 1.6, 0);
  step();
  camera.updateMatrixWorld();
  const prevViewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  camera.position.x += 0.3;
  camera.rotateY(THREE.MathUtils.degToRad(2));
  const resolve = step()!;
  camera.updateMatrixWorld();
  const expected = new THREE.Matrix4().multiplyMatrices(prevViewProj, camera.matrixWorld);
  assert.ok((resolve.values.uReproject as THREE.Matrix4).equals(expected));
  // A point seen now lands where the previous camera saw it, and its w is the previous view depth.
  const world = new THREE.Vector3(1, 2, -20);
  const view = world.clone().applyMatrix4(camera.matrixWorldInverse);
  const prev = new THREE.Vector4(view.x, view.y, view.z, 1).applyMatrix4(expected);
  const direct = new THREE.Vector4(world.x, world.y, world.z, 1).applyMatrix4(prevViewProj);
  assert.ok(Math.abs(prev.x / prev.w - direct.x / direct.w) < 1e-9 && Math.abs(prev.w - 20) < 1e-9);
});

test('cuts, view switches, window swaps, quality, size, motion and inactive frames drop the history', () => {
  const { post, camera, frame, terrain, step } = fixture();
  const valid = () => step()!.values.uHistoryValid;
  step();
  assert.equal(valid(), 1);
  camera.position.z -= 1.0;   // a dolly under the cut distance keeps the history
  assert.equal(valid(), 1);
  camera.position.z -= 2.0;   // a jump past it does not
  assert.equal(valid(), 0);
  assert.equal((post.debug.scenePass as unknown as { temporal: { reason: string } }).temporal.reason, 'cut');
  camera.rotateY(THREE.MathUtils.degToRad(5));
  assert.equal(valid(), 1);
  camera.rotateY(THREE.MathUtils.degToRad(12));
  assert.equal(valid(), 0);
  const changes: [string, () => void][] = [
    ['mode', () => { frame.mode = 'cinematic'; }],
    ['swap', () => { terrain.uOrigin.value.x += 64; }],
    ['quality', () => post.setQuality('high')],
    ['size', () => post.setSize(1441, 900, 1)],
    ['manual', () => post.resetTemporalHistory()],
    ['camera', () => { post.setCamera(new THREE.OrthographicCamera()); post.setCamera(camera); }],
  ];
  for (const [reason, change] of changes) {
    assert.equal(valid(), 1, `${reason}: settled before the change`);
    change();
    assert.equal(valid(), 0, reason);
  }
  assert.equal(valid(), 1);
  assert.equal(step(true), undefined, 'reduced motion has no shafts');
  assert.equal(valid(), 0, 'and starts over afterwards');
  frame.env.rain = 0.9;
  assert.equal(step(), undefined, 'rain gates the shafts off');
  frame.env.rain = 0;
  assert.equal(valid(), 0);
  post.dispose();
});

test('the temporal switch falls back to the raw march and the jitter walks the golden ratio', () => {
  const { post, step, march, grade, draws } = fixture();
  const jitters: number[] = [];
  for (let i = 0; i < 6; i++) { step(); jitters.push(Number(march()!.values.uJitter)); }
  for (let i = 1; i < jitters.length; i++) {
    const delta = (jitters[i] - jitters[i - 1] + 1) % 1;
    assert.ok(Math.abs(delta - 0.6180339887498949) < 1e-9, `step ${i}`);
    assert.ok(jitters[i] >= 0 && jitters[i] < 1);
  }
  post.effects.temporal = false;
  assert.equal(step(), undefined);
  assert.equal(march()!.values.uJitter, 0, 'a fixed stipple when nothing integrates it');
  assert.equal(grade().values.tGodrays, march()!.target!.texture);
  assert.ok(!draws.some(d => 'uHistoryValid' in d.values));
  post.effects.temporal = true;
  assert.equal(step()!.values.uHistoryValid, 0);
  post.dispose();
});

test('frames reuse the same matrices and uniforms (no per-frame allocation on the shaft path)', () => {
  const { post, camera, step, recorded } = fixture();
  const resolve = post.debug.scenePass as unknown as { resolve: THREE.ShaderMaterial; shafts: THREE.ShaderMaterial };
  const before = [resolve.resolve.uniforms.uReproject.value, resolve.resolve.uniforms.uInvProj.value, resolve.shafts.uniforms.uJitter];
  const created = { matrices: 0, vectors: 0 };
  const m4 = THREE.Matrix4.prototype.clone, v3 = THREE.Vector3.prototype.clone;
  step();
  const own = recorded.clones;
  THREE.Matrix4.prototype.clone = function () { created.matrices++; return m4.call(this); };
  THREE.Vector3.prototype.clone = function () { created.vectors++; return v3.call(this); };
  try {
    for (let i = 0; i < 8; i++) { camera.rotateY(0.01); step(); }
  } finally {
    THREE.Matrix4.prototype.clone = m4;
    THREE.Vector3.prototype.clone = v3;
  }
  // Every clone came from the recording renderer itself, none from Post.
  assert.ok(recorded.clones - own > 0);
  assert.equal(created.matrices, recorded.clones - own);
  assert.equal(created.vectors, 0);
  assert.deepEqual([resolve.resolve.uniforms.uReproject.value, resolve.resolve.uniforms.uInvProj.value, resolve.shafts.uniforms.uJitter], before);
  post.dispose();
});

test('terrain-relative air: humid valley floors scatter most, ridges and upper air thin out, edges fall back', () => {
  assert.match(TERRAIN_MIST_GLSL, /vec2 terrainAir\(vec3 world\)/);
  assert.match(TERRAIN_MIST_GLSL, new RegExp(`/ ${MIST_SCALE.toFixed(1)}\\)`));
  assert.match(TERRAIN_MIST_GLSL, new RegExp(`/ ${AIR_THIN_SCALE.toFixed(1)}\\)`));
  assert.match(TERRAIN_MIST_GLSL, new RegExp(`smoothstep\\(4\\.0, ${RIDGE_RISE.toFixed(1)}`));
  // A transcription of terrainAir for its shape.
  const step = THREE.MathUtils.smoothstep;
  const air = (y: number, ground: number | null, margin = 100) => {
    const above = y - WATER_LEVEL, thin = Math.exp(-Math.max(above, 0) / AIR_THIN_SCALE);
    if (ground === null || margin <= 0) return [0.55 * thin, above];
    const h = y - ground, valley = 1 - step(ground - WATER_LEVEL, 4, RIDGE_RISE);
    const humid = Math.exp(-Math.max(h, 0) / MIST_SCALE) * (0.35 + 0.65 * valley), w = step(margin, 0, 12);
    return [0.55 * thin + w * 1.6 * humid, h * w + above * (1 - w)];
  };
  const valleyFloor = air(1.5, 0.5)[0], valleyHigh = air(20.5, 0.5)[0], ridgeFloor = air(41, 40)[0];
  assert.ok(valleyFloor > 2 * valleyHigh, 'mist hugs the ground');
  assert.ok(valleyFloor > 2 * ridgeFloor, 'ridge air keeps about a third of the valley humidity');
  assert.ok(air(1.5, 0.5, -1)[0] < 0.6 && air(1.5, null)[0] < 0.6, 'no mist shelf beyond the surveyed window');
  assert.ok(Math.abs(air(1.5, 0.5, 6)[0] - (air(1.5, 0.5, -1)[0] + 0.5 * (valleyFloor - air(1.5, 0.5, -1)[0]))) < 1e-9, 'window edge blends');
  // Extinction over the full 35 m march in dense valley air leaves most of the far light.
  assert.ok(Math.exp(-SHAFT_EXTINCTION * valleyFloor * 35) > 0.5);
});

test('low-sun extrusion reports its cap and the tallest caster it still includes', () => {
  const uniforms = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  const rig = createSky(uniforms, new Owner());
  const camera = new THREE.PerspectiveCamera(50, 1.6, 0.4, 9000);
  camera.position.set(0, 1.6, 0);
  camera.lookAt(0, 1.6, -50);
  camera.updateMatrixWorld();
  const target = new THREE.Vector3(0, 0.5, -12);
  assert.equal(rig.shadowReachCap, SHADOW_REACH_CAP);
  assert.equal(SHADOW_REACH_CAP, 220);
  const fit = (y: number, cap?: number) => {
    uniforms.uKeyDir.value.set(0, y, -Math.sqrt(1 - y * y));
    if (cap !== undefined) rig.shadowReachCap = cap;
    rig.followShadowFitted(camera, target, 26, () => 0);
    const sc = rig.key.shadow.camera;
    return { ...rig.diagnostics.reach, depth: sc.far - sc.near };
  };
  const low = fit(0.117);
  assert.ok(low.clamped && low.used === 220);
  assert.ok(Math.abs(low.wanted - 36 / 0.117) < 1e-9, 'floor-to-canopy span over the solar height');
  assert.ok(Math.abs(low.casterHeight - 220 * 0.117) < 1e-9);
  const open = fit(0.117, 4000);
  assert.ok(!open.clamped && open.used === open.wanted);
  assert.ok(Math.abs(open.depth - low.depth - (open.wanted - 220)) <= 2, 'only the light-ward plane moves');
  const high = fit(0.5, SHADOW_REACH_CAP);
  assert.ok(!high.clamped && Math.abs(high.used - 72) < 1e-9);
  rig.shadowReachCap = 0;
  assert.equal(fit(0.117).used, 220, 'a non-positive cap falls back to the default');
});
