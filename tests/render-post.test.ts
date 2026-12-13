/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createPost, SHAFT_FEEDBACK, SHAFT_GAIN, SHAFT_PHASE } from '../src/render/env/post';
import { patchMaterial, createEnvState, createSharedUniforms, type EnvFrame } from '../src/render/env/shared';
import type { KeepCandidate } from '../src/render/env/occluders';
import { closeViewRatio, farBloomSuppressed, farStrategyView, CAP_OFF_MS, CAP_ON_MS, HIGH_STEP_RATIO, INTERNAL_RATIO, SMOOTH_RATIO, createMissTracker, createPace, easuConstants, observeInterval, outputSizes, recordFrameInterval, shouldRender } from '../src/render/env/output';

test('output sizes: native backing with FSR only when the internal image is smaller than the display', () => {
  const a = outputSizes(1440, 900, 2, INTERNAL_RATIO.high);
  assert.deepEqual([a.fsr, a.nativeW, a.nativeH, a.internalW, a.internalH], [true, 2880, 1800, 1440, 900]);
  const b = outputSizes(1440, 900, 1.5, INTERNAL_RATIO.high);
  assert.deepEqual([b.fsr, b.nativeW, b.internalW], [true, 2160, 1440]);
  const c = outputSizes(1440, 900, 1, INTERNAL_RATIO.high);
  assert.deepEqual([c.fsr, c.nativeW, c.internalW], [false, 1440, 1440], 'DPR 1: internal = native, no upscale');
  const d = outputSizes(1440, 900, 3, INTERNAL_RATIO.high);
  assert.equal(d.nativeW, 2880, 'native capped at 2');
  const e = outputSizes(1440, 900, 1.03, INTERNAL_RATIO.high);
  assert.equal(e.fsr, false, 'within 4 %: the canvas takes the internal size directly');
  assert.equal(outputSizes(1440, 900, 2, 1.0, false).fsr, false, 'FSR off falls back to the browser upscale');
});

test('EASU constants map output pixel centres onto input pixel centres', () => {
  const [sx, sy, ox, oy] = easuConstants(1728, 1080, 2880, 1800);
  assert.ok(Math.abs(sx - 0.6) < 1e-12 && Math.abs(sy - 0.6) < 1e-12);
  // Output pixel i covers [i, i + 1); its centre i + 0.5 maps to input (i + 0.5) × 0.6, i.e. index space − 0.5.
  for (const i of [0, 1, 7, 2879]) assert.ok(Math.abs(i * sx + ox - ((i + 0.5) * 0.6 - 0.5)) < 1e-9);
  assert.ok(Math.abs(oy - (0.5 * 0.6 - 0.5)) < 1e-12);
});

test('pacing: 120 Hz displays render every other frame when capped; 60 Hz displays always render; hysteresis', () => {
  const s = createPace();
  for (let i = 0; i < 64; i++) observeInterval(s, 1000 / 120);
  assert.equal(s.capped, true);
  let rendered = 0;
  for (let i = 0; i < 120; i++) if (shouldRender(s, i * 1000 / 120, true)) rendered++;
  assert.equal(rendered, 60, 'half the frames at 120 Hz');
  rendered = 0;
  for (let i = 120; i < 240; i++) if (shouldRender(s, i * 1000 / 120, false)) rendered++;
  assert.equal(rendered, 120, 'uncapped by the setting');
  const t = createPace();
  for (let i = 0; i < 64; i++) observeInterval(t, 1000 / 60);
  assert.equal(t.capped, false);
  rendered = 0;
  for (let i = 0; i < 60; i++) if (shouldRender(t, i * 1000 / 60, true)) rendered++;
  assert.equal(rendered, 60);
  // Between the thresholds the state holds.
  const u = createPace();
  for (let i = 0; i < 64; i++) observeInterval(u, (CAP_ON_MS + CAP_OFF_MS) / 2);
  assert.equal(u.capped, false, 'not switched on between thresholds');
  for (let i = 0; i < 64; i++) observeInterval(u, 1000 / 144);
  assert.equal(u.capped, true);
  for (let i = 0; i < 64; i++) observeInterval(u, (CAP_ON_MS + CAP_OFF_MS) / 2);
  assert.equal(u.capped, true, 'not switched off between thresholds');
  // Dropped frames (long intervals) do not stretch the display estimate.
  const v = createPace();
  for (let i = 0; i < 64; i++) observeInterval(v, i % 3 ? 1000 / 120 : 25);
  assert.equal(v.capped, true);
});

test('High steps on more than 5% missed intervals in two seconds and recovers at 2% over six seconds', () => {
  const state = createMissTracker();
  // Every 100 intervals total 2 s. Place the misses last so the next sample rolls a good one out.
  for (let i = 0; i < 95; ++i) assert.equal(recordFrameInterval(state, 17.5), false);
  for (let i = 0; i < 5; ++i) assert.equal(recordFrameInterval(state, 67.5), false);
  near(state.missShare, 0.05);
  assert.equal(recordFrameInterval(state, 18), true);
  near(state.missShare, 0.06);
  assert.equal(outputSizes(1440, 900, 2, HIGH_STEP_RATIO).internalH, 810);
  // Exactly 2% missed at a custom budget (6 out of 300), no release one frame early.
  for (let i = 0; i < 299; ++i) assert.equal(recordFrameInterval(state, i % 50 === 0 ? 69 : 19, 19), true);
  assert.equal(recordFrameInterval(state, 19, 19), false);
  near(state.missShare, 0.02);
  assert.equal(state.highStep, false);
});

test('the miss tracker rolls across frame boundaries, ignores invalid samples and resists premature recovery', () => {
  const state = createMissTracker();
  for (const ms of [0, -1, NaN, Infinity]) recordFrameInterval(state, ms);
  for (let i = 0; i < 59; ++i) assert.equal(recordFrameInterval(state, 1000 / 30), false);
  assert.equal(recordFrameInterval(state, 1000 / 30), true);
  for (let i = 0; i < 600; ++i) assert.equal(recordFrameInterval(state, i % 20 === 0 ? 32 : 16), true);
  for (let i = 0; i < 800; ++i) recordFrameInterval(state, 1000 / 120);
  assert.equal(state.highStep, false);
  near(state.missShare, 0);
});

type Target = THREE.WebGLRenderTarget;
type Draw = {
  target: Target | null;
  material: THREE.ShaderMaterial | null;
  values: Record<string, unknown>;
};

function fixture(status = [true]) {
  const camera = new THREE.PerspectiveCamera(42, 1.6, 0.4, 9000);
  const scene = new THREE.Scene();
  const initial = new THREE.WebGLRenderTarget();
  const draws: Draw[] = [];
  const initialized = new Set<Target>();
  const compiled = new Map<THREE.Material, Set<Target | null>>();
  const backing = new THREE.Vector2(2880, 1800);
  let target: Target | null = initial, face = 2, mip = 1, probes = 0;
  const gl = { FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 2, checkFramebufferStatus: () => status[probes++] ? 2 : 0 };
  const noop = () => {};
  const renderer = {
    getPixelRatio: () => 2, getDrawingBufferSize: (size: THREE.Vector2) => size.copy(backing),
    getRenderTarget: () => target, getActiveCubeFace: () => face, getActiveMipmapLevel: () => mip,
    setRenderTarget(next: Target | null, f = 0, m = 0) { target = next; face = f; mip = m; },
    getContext: () => gl, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.45, outputColorSpace: THREE.SRGBColorSpace,
    initRenderTarget: (t: Target) => initialized.add(t), initTexture: noop,
    getClearColor: (c: THREE.Color) => c, getClearAlpha: () => 1, setClearColor: noop, setClearAlpha: noop,
    autoClear: false, clear: noop,
    async compileAsync(group: THREE.Scene) {
      for (const mesh of group.children) {
        assert.ok(mesh instanceof THREE.Mesh);
        const targets = compiled.get(mesh.material) ?? new Set();
        targets.add(target);
        compiled.set(mesh.material, targets);
      }
    },
    render(object: THREE.Object3D) {
      const material = object instanceof THREE.Mesh ? object.material as THREE.ShaderMaterial : null;
      const values: Draw['values'] = {};
      for (const [key, { value }] of Object.entries(material?.uniforms ?? {})) {
        if (typeof value === 'number' || value instanceof THREE.Texture) values[key] = value;
        else if (value instanceof THREE.Vector2 || value instanceof THREE.Vector3 || value instanceof THREE.Vector4) values[key] = value.toArray();
        else if (value instanceof Float32Array) values[key] = Array.from(value);
        if (value instanceof THREE.Texture) assert.notEqual(value, target?.texture, key);
      }
      draws.push({ material, target, values });
    },
  } as unknown as THREE.WebGLRenderer;
  const post = createPost(renderer, scene, camera);
  assert.equal(target, initial);
  assert.deepEqual([face, mip], [2, 1]);
  post.setSize(1440, 900, 1.2);
  post.setQuality('high');
  post.setAoWeight(0);
  const frame: EnvFrame = { camera, env: createEnvState(), mode: 'close', quality: 'high', weatherLayer: true,
    dt: 1 / 60, elapsed: 0, pixelWorld: 0.01, target: new THREE.Vector3() };
  Object.assign(frame.env, { daylight: 1, night: 0, rain: 0, cloud: 0.2 });
  frame.env.sunDir.set(0, 0.25, -1).normalize();
  const key = new THREE.DirectionalLight();
  key.shadow.map = new THREE.WebGLRenderTarget(16, 16);
  const depth = new THREE.DepthTexture(16, 16);
  depth.compareFunction = THREE.LessEqualCompare;
  key.shadow.map.depthTexture = depth;
  const light = { key, sunIntensity: 2, sunColor: new THREE.Color(1, 0.6, 0.2), wetDay: 0 };
  const render = (dt = frame.dt) => {
    draws.length = 0;
    post.render(dt);
    assert.equal(target, initial);
  };
  const draw = (key: string) => {
    const found = draws.find(d => key in d.values);
    assert.ok(found, key);
    return found;
  };
  const material = (key: string) => {
    const found = post.materials().find(m => m instanceof THREE.ShaderMaterial && key in m.uniforms);
    assert.ok(found instanceof THREE.ShaderMaterial, key);
    return found;
  };
  return { scene, post, camera, frame, light, draws, draw, material, render, renderer, initialized, compiled, backing, probes: () => probes };
}

function near(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

test('grade, history and finish cells are local to each Post', () => {
  const a = fixture(), b = fixture();
  const au = a.material('uLift').uniforms, bu = b.material('uLift').uniforms;
  for (const key of Object.keys(au)) {
    assert.notEqual(au[key], bu[key], key);
    if (au[key].value?.isVector3) assert.notEqual(au[key].value, bu[key].value);
  }
  for (const f of [a, b]) for (const key of ['uGrain', 'uTime', 'uVignette']) {
    assert.equal(f.material('uSharp').uniforms[key], f.material('uLift').uniforms[key]);
  }
  a.post.setUpscale(true, 2880, 1800);
  a.post.setFocus(7, 6);
  Object.assign(a.frame.env, { flash: 0.2, night: 1, sunAltitude: -1 });
  a.post.grade(a.frame.env, 7, true, 0.25);
  b.frame.env.sunAltitude = 1;
  b.post.grade(b.frame.env, 12, false);
  a.render(); b.render();
  assert.deepEqual([au.uTime.value, au.uFlash.value, au.uDofK.value, au.uFinal.value], [7, 0.5, 6, 0]);
  assert.deepEqual([bu.uTime.value, bu.uFlash.value, bu.uDofK.value, bu.uFinal.value], [12, 0, 0, 1]);
  near(au.uGain.value.x, 0.92 * 0.75);
  near(bu.uGain.value.x, 1.02);
  near(au.uNeutralScale.value, 0.85);
  near(au.uSat.value, 0.5);
  near(au.uVignette.value, 0.20);
  near(bu.uNeutralScale.value, 1);
  near(bu.uSat.value, 1);
  near(bu.uVignette.value, 0.3);
  assert.notEqual(au.tAdapt.value, bu.tAdapt.value);
  a.post.dispose(); b.post.dispose();
});

test('adaptation publishes this frame before grading and seeds again after bypass', () => {
  const { post, render, draw, draws } = fixture();
  const history: THREE.Texture[] = [];
  let seed: unknown;
  for (const dt of [0, 1 / 60, 1.5]) {
    render(dt);
    const adapt = draw('uFirst'), grade = draw('uAdaptOn');
    const current = adapt.target!.texture;
    assert.equal(draw('tSrc').values.tSrc, post.sceneTarget.texture);
    assert.equal(adapt.values.uFirst, history.length ? 0 : 1);
    near(Number(adapt.values.uRate), 1 - Math.exp(-dt / 1.5));
    if (!history.length) seed = adapt.values.tPrev;
    assert.equal(adapt.values.tPrev, history.at(-1) ?? seed);
    assert.notEqual(adapt.values.tPrev, current);
    assert.equal(grade.values.tAdapt, current);
    assert.equal(grade.values.uAdaptOn, 1);
    history.push(current);
  }
  assert.equal(history[0], history[2]);
  post.debug.exposure.enabled = false;
  render();
  assert.equal(draws.some(d => 'tSrc' in d.values || 'uFirst' in d.values), false);
  assert.equal(draw('uAdaptOn').values.uAdaptOn, 0);
  assert.equal(draw('uAdaptOn').values.tAdapt, seed);
  post.debug.exposure.enabled = true;
  render();
  assert.equal(draw('uFirst').values.uFirst, 1);
  assert.equal(draw('uFirst').values.tPrev, seed);
  post.dispose();
});

test('meter seeds R and B, keeps G raw, and the wet toe follows eased B through a flash', () => {
  const { post, render, draw, material } = fixture();
  const history = material('uFirst').fragmentShader, grade = material('uAdaptOn').fragmentShader;
  assert.match(history, /easedK = uFirst > 0\.5 \? k : mix\(prev\.r, k, uRate\)/);
  assert.match(history, /easedLum = uFirst > 0\.5 \? rawLum : mix\(prev\.b, rawLum, uRate\)/);
  assert.match(history, /vec4\(easedK, rawLum, easedLum, 1\.0\)/);
  assert.match(grade, /src\.rgb \*= meter\.r/);
  assert.match(grade, /meter\.b > 0\.0/);
  assert.match(grade, /0\.016 \/ max\(meter\.b, 0\.012\)/);
  assert.doesNotMatch(grade, /meter\.g/);
  const exposure = (y: number, night: number) => THREE.MathUtils.clamp(
    THREE.MathUtils.clamp(y, 0.012 - 0.007 * night, 0.55) / y, 0.5, 2.83);
  const toe = (wet: number, y: number, b: number) =>
    1 + wet * (1 - THREE.MathUtils.smoothstep(y, 0.025, 0.12)) * (THREE.MathUtils.clamp(0.016 / Math.max(b, 0.012), 1, 1.2) - 1);
  near(exposure(0.004, 0), 2.83);
  near(exposure(0.008, 1), 1);
  near(exposure(1.2, 0), 0.5);
  near(toe(1, 0.01, 0.012), 1.2);
  near(toe(0, 0.01, 0.012), 1);
  near(toe(1, 0.12, 0.012), 1);
  let r = 0, b = 0;
  for (const g of [0.014, 0.1, 0.004]) {
    render(1 / 60);
    const { uFirst, uRate } = draw('uFirst').values;
    const t = uFirst ? 1 : Number(uRate);
    r += (exposure(g, 0) - r) * t;
    b += (g - b) * t;
    if (g === 0.014) { near(r, 1); near(b, g); }
    if (g === 0.1) { near(b, g - 0.086 * Math.exp(-1/90)); assert.ok(toe(1, 0.01, b) > toe(1, 0.01, g)); }
    if (g === 0.004) { near(r, 1 + 1.83 * (1 - Math.exp(-1/90))); assert.ok(b > g); }
  }
  post.dispose();
});

test('telemetry reads raw green and eased blue only on request, and reports actual bloom draws', () => {
  const { post, renderer, frame, light, render, draw, draws } = fixture();
  let reads = 0;
  const half = THREE.DataUtils.toHalfFloat;
  const readback = (target: Target, x: number, y: number, w: number, h: number, pixel: Uint16Array) => {
    ++reads;
    assert.equal(target, draw('uFirst').target);
    assert.deepEqual([x, y, w, h], [0, 0, 1, 1]);
    pixel.set([half(1.5), half(0.125), half(0.014), half(1)]);
  };
  Object.assign(renderer, { readRenderTargetPixels: readback });
  assert.deepEqual(post.telemetry(), { meterLuma: 0, wetToe: 0, activeBloomPasses: 0 });
  light.wetDay = 0.5;
  post.setSunRays(frame, light, false);
  render(); render();
  assert.equal(reads, 0);
  const stats = post.telemetry();
  assert.equal(reads, 1);
  near(stats.meterLuma, 0.125);
  near(stats.wetToe, 0.5 * (0.016 / THREE.DataUtils.fromHalfFloat(half(0.014)) - 1));
  assert.equal(stats.activeBloomPasses, draws.indexOf(draw('bloomStrength')) - draws.indexOf(draw('luminosityThreshold')) + 1);
  post.debug.exposure.enabled = false;
  post.setQuality('low');
  render();
  assert.deepEqual(post.telemetry(), { meterLuma: 0, wetToe: 0, activeBloomPasses: 0 });
  assert.equal(reads, 1);
  post.dispose();
});

test('day, golden, night and storm grades preserve their normalized display weights', () => {
  const { post, frame, material } = fixture();
  const u = material('uLift').uniforms;
  Object.assign(frame.env, { sunAltitude: THREE.MathUtils.degToRad(16), cloud: 0.8, rain: 0.1, night: 0.2 });
  post.grade(frame.env, 3, true);
  const weights = [0.32, 0.26, 0.2, 0.22];
  for (const [key, values] of Object.entries({
    uLift: [0.008, 0.016, 0.012, 0.008], uGamma: [1.03, 1.06, 1.01, 1], uGain: [1.02, 1.08, 0.92, 0.96],
    uShadowTint: [-0.004, -0.004, 0, 0], uHighTint: [0.012, 0.035, -0.01, 0], uSat: [1, 1.05, 0.5, 0.8],
  })) near(key === 'uSat' ? u[key].value : u[key].value.x, values.reduce((sum, v, i) => sum + v * weights[i], 0));
  post.dispose();
});

const animal = (id = 1, x = 0, z = -5): KeepCandidate =>
  ({ id, x, y: 0, z, r: 0.7, visible: true, sx: 0, sy: 0, host: -1, hostTree: -1 });

test('camera depths round trip in metres under perspective zoom and orthographic projection', () => {
  const { post, frame, camera, light, material } = fixture();
  const u = material('uCount').uniforms;
  for (const cam of [camera, new THREE.PerspectiveCamera(42, 1.6, 4, 9000), new THREE.OrthographicCamera(-80, 80, 50, -50, 1, 1400)]) {
    post.setCamera(cam);
    frame.camera = cam;
    post.setSunRays(frame, light, false);
    const n = u.uNear.value, f = u.uFar.value;
    assert.equal(u.uOrtho.value, Number(cam instanceof THREE.OrthographicCamera));
    assert.ok(u.uProj.value.equals(cam.projectionMatrix));
    for (const z of [n, 12, 40, f]) {
      const p = new THREE.Vector3(0, 0, -z).applyMatrix4(u.uProj.value);
      const d = p.z * 0.5 + 0.5;
      if (z === 12 && cam === camera) near(d, 0.9667096315391794);
      if (z === 12 && u.uOrtho.value) near(d, 0.007862759113652584);
      near(-p.applyMatrix4(u.uInvProj.value).z, z, 1e-7);
      const depth = Math.fround(d);
      if (z === f) assert.equal(depth, 1);
      else near(u.uOrtho.value ? n + depth * (f - n) : n * f / (f * (1 - depth) + n * depth), z, 0.0001);
    }
  }
  post.dispose();
});

test('contact bounds use only the visible selected prefix and pair each padded box with its own range', () => {
  const { camera, post, frame, light, render, draw, draws } = fixture();
  post.setSunRays(frame, light, false);
  const c = animal();
  post.setContactTargets([c], 1, [1], 1);
  render();
  const trace = draw('uCount');
  const scale = 270 / (4 * Math.tan(THREE.MathUtils.degToRad(21)));
  const pad = Math.ceil(scale) + 2;
  assert.deepEqual(draw('uBounds').values.uBounds, [432-pad, 270-pad, 432+pad, 270+pad]);
  assert.deepEqual(trace.target!.scissor.toArray(), [432-pad, 270-pad, 2*pad, 2*pad]);
  assert.equal(trace.target!.scissorTest, true);
  assert.equal(trace.target!.texture.minFilter, THREE.NearestFilter);
  const subjects = [animal(1, -3), animal(2, 5, -9), animal(3, 0, -17.5)];
  post.setContactTargets(subjects, 3, [2, 1, 3], 2);
  subjects[0].visible = false;
  render();
  const { uCount, uRange, uRect } = draw('uCount').values;
  assert.equal(uCount, 2);
  assert.deepEqual((uRange as number[]).slice(0, 4), [8, 10, 4, 6]);
  const boxes = uRect as number[];
  assert.ok(boxes[6] < boxes[0]);
  assert.equal(boxes[4], 0);
  assert.equal(boxes[2], 864);
  post.setContactTargets(subjects, 3, [3], 1);
  render();
  assert.deepEqual((draw('uCount').values.uRange as number[]).slice(0, 2), [16.5, 18]);
  const invalid = [animal(-1), subjects[0], animal(4, 0, 2), animal(5, 0, -0.3), animal(6, 0, -20),
    animal(7, 12), animal(8, NaN), { ...animal(9), r: 0 }, c];
  post.setContactTargets(invalid, 8, [-1, 1, 4, 5, 6, 7, 8, 9], 8);
  render();
  assert.equal(draws.some(d => 'uCount' in d.values), false);
  assert.deepEqual(draw('uBounds').values.uBounds, [0, 0, 0, 0]);
  post.setContactTargets([c], 1, [1], 1);
  post.setContactTargets([c], 1, [1], 0);
  assert.equal(post.effects.contactActive, false);
  post.setContactTargets([c], 0, [1], 1);
  assert.equal(post.effects.contactActive, false);
  camera.near = 4; camera.updateProjectionMatrix();
  post.setSunRays(frame, light, false);
  post.setContactTargets([animal(1, 0, -3)], 1, [1], 1);
  assert.equal(post.effects.contactActive, false);
  post.dispose();
});

test('contact uses the current key comparison map when present and releases that binding on fallback', () => {
  const { post, frame, light, render, draw } = fixture();
  const key = new THREE.DirectionalLight();
  post.setSunRays(frame, { ...light, key }, false);
  post.setContactTargets([animal()], 1, [1], 1);
  const map = new THREE.WebGLRenderTarget(8, 8);
  const depth = new THREE.DepthTexture(8, 8);
  depth.compareFunction = THREE.LessEqualCompare;
  map.depthTexture = depth;
  key.shadow.map = map;
  render();
  assert.equal(draw('uCount').values.tKeyShadow, depth);
  assert.equal(draw('uCount').values.uHasShadow, 1);
  key.shadow.map = null;
  render();
  assert.notEqual(draw('uCount').values.tKeyShadow, depth);
  assert.equal(draw('uCount').values.uHasShadow, 0);
  map.dispose();
  post.dispose();
});

test('contact and shafts both follow the key shadow fade', () => {
  const { post, frame, light, render, draw, draws } = fixture();
  const key = light.key;
  post.effects.rays = true;
  for (const visibility of [1, 0.35, 0, 0.05]) {
    key.shadow.intensity = visibility;
    post.setSunRays(frame, { ...light, key }, false);
    post.setContactTargets([animal()], 1, [1], 1);
    render();
    near(Number(draw('uContactGain').values.uContactGain), 0.25 * visibility);
    assert.equal(draws.some(d => 'uCount' in d.values), visibility > 0);
    near(Number(draw('uRayGain').values.uRayGain), SHAFT_GAIN * visibility);
  }
  post.dispose();
});

test('off-screen sunlight uses the current view and PCF matrix and releases missing maps', () => {
  const { camera, post, frame, light, draw, render, material, draws } = fixture();
  post.effects.rays = true;
  const sun = frame.env.sunDir, color = light.sunColor.clone();
  const shadow = light.key.shadow, map = shadow.map!;
  const terrain = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  const u = material('uTaps').uniforms;
  camera.setViewOffset(1000, 1000, 0, 800, 1000, 1000);
  for (const shift of [0, 100]) {
    camera.position.x = shift;
    camera.updateMatrixWorld();
    assert.ok(sun.clone().add(camera.position).project(camera).y > 1, 'disc above frame');
    post.setSunRays(frame, { ...light, terrain }, false);
    assert.ok(post.effects.raysActive && post.needsDepth);
    shadow.matrix.makeTranslation(2, 3, shift); // refreshed by the scene draw after setSunRays
    render();
    assert.equal(draw('uTaps').values.tKeyShadow, map.depthTexture);
    assert.ok(u.uViewToShadow.value.equals(new THREE.Matrix4().multiplyMatrices(shadow.matrix, camera.matrixWorld)));
    assert.ok(u.uInvProj.value.equals(camera.projectionMatrixInverse));
    assert.equal(u.uViewToWorld.value, camera.matrixWorld);
    near(Number(draw('uRayGain').values.uRayGain), SHAFT_GAIN);
    const [r, g, b] = draw('uRayGain').values.uRayColor as number[];
    near(0.2126 * r + 0.7152 * g + 0.0722 * b, 1);
    if (!shift) {
      assert.equal(u.uHeightHalf.value, 0);
      terrain.uHeightHalf.value = 2;
      terrain.uHeight.value = new THREE.DataTexture(new Float32Array(25), 5, 5, THREE.RedFormat, THREE.FloatType);
      terrain.uOrigin.value.set(100, 20);
    } else {
      assert.equal(u.uHeightHalf.value, 2);
      assert.equal(u.uHeight.value, terrain.uHeight.value);
      assert.deepEqual(u.uOrigin.value.toArray(), [100, 20]);
    }
  }
  assert.ok(light.sunColor.equals(color));
  sun.set(1, 0.25, 0).normalize();
  post.setSunRays(frame, light, false);
  assert.ok(post.effects.raysActive, 'side lighting');
  for (const missing of [true, false]) {
    shadow.map = missing ? null : map;
    map.depthTexture!.compareFunction = null;
    post.setSunRays(frame, light, false);
    assert.equal(post.effects.raysActive, false);
    assert.equal(post.needsDepth, false);
    render();
    assert.ok(!draws.some(d => 'uTaps' in d.values));
    assert.equal(draw('uRayGain').values.uRayGain, 0);
  }
  map.depthTexture!.compareFunction = THREE.LessEqualCompare;
  post.setSunRays(frame, { ...light, keySource: 'moon' }, false);
  assert.equal(post.effects.raysActive, false);
  post.dispose();
});

test('live A/B switches add only the contact and ray draws with matching depth and gain gates', () => {
  const { post, frame, light, render, draw, draws } = fixture();
  const fx = post.effects;
  assert.deepEqual([fx.contact, fx.rays, fx.taps, fx.contactActive, fx.raysActive], [true, true, 8, false, false]);
  assert.throws(() => Reflect.set(fx, 'taps', 16), RangeError);
  post.setSunRays(frame, light, false);
  post.setContactTargets([animal()], 1, [1], 1);
  let baseline = 0;
  for (let i = 0; i < 4; i++) {
    fx.contact = !!(i & 1); fx.rays = !!(i & 2); fx.taps = i & 1 ? 32 : 24;
    assert.equal(post.effects, fx);
    assert.deepEqual([fx.contactActive, fx.raysActive, post.needsDepth], [fx.contact, fx.rays, i !== 0]);
    render();
    if (!i) baseline = draws.length;
    // The shaft march is followed by its temporal resolve.
    const extra = Number(fx.contact) + 2 * Number(fx.rays);
    assert.equal(draws.length, baseline + extra);
    assert.equal(draws[0].target, post.sceneTarget);
    const copy = draw('uContactGain').values, grade = draw('uRayGain').values;
    assert.equal(draws[extra+1].values, copy);
    assert.equal(copy.uContactGain, fx.contact ? 0.25 : 0);
    assert.equal(grade.uRayGain, fx.rays ? SHAFT_GAIN : 0);
    assert.equal(draw('tSrc').values.tSrc, post.sceneTarget.texture);
    if (fx.contact) {
      assert.equal(draw('uCount').values.tDepth, post.sceneTarget.depthTexture);
      assert.equal(copy.tContact, draw('uCount').target!.texture);
    } else assert.ok(copy.tContact instanceof THREE.DataTexture);
    if (fx.rays) {
      assert.equal(draw('uTaps').values.uTaps, fx.taps === 24 ? 10 : 12);
      assert.equal(draw('uTaps').values.tDepth, post.sceneTarget.depthTexture);
      assert.equal(draw('uTaps').values.tKeyShadow, light.key.shadow.map!.depthTexture);
      const resolve = draw('uHistoryValid');
      assert.equal(resolve.values.tCurrent, draw('uTaps').target!.texture);
      assert.notEqual(resolve.target, draw('uTaps').target);
      assert.equal(grade.tGodrays, resolve.target!.texture);
    } else assert.ok(grade.tGodrays instanceof THREE.DataTexture);
  }
  post.debug.output.enabled = false;
  fx.contact = false;
  assert.equal(post.needsDepth, false);
  assert.equal(fx.raysActive, false);
  post.dispose();
});

test('depth tracks actual AO, focus and solar readers through quality, weather, motion and camera changes', () => {
  const { post, frame, light, camera, render, draw } = fixture();
  post.setAoWeight(0.01);
  assert.equal(post.needsDepth, false);
  post.setAoWeight(0.02);
  assert.equal(post.needsDepth, true);
  post.setAoWeight(1);
  post.setQuality('medium');
  assert.equal(post.needsDepth, false);
  post.setFocus(5, 3.5);
  assert.equal(post.needsDepth, true);
  post.setFocus(5, -1);
  assert.equal(post.needsDepth, false);
  post.setAoWeight(0);
  post.effects.rays = true;
  const check = (contact: boolean, rays: boolean, reduced = false) => {
    post.setSunRays(frame, light, reduced);
    post.setContactTargets([animal()], 1, [1], 1);
    assert.deepEqual([post.effects.contactActive, post.effects.raysActive, post.needsDepth], [contact, rays, contact || rays]);
  };
  check(false, false);
  post.setQuality('low'); check(false, false);
  post.setQuality('high'); check(true, true);
  frame.mode = 'rts'; check(false, false);
  frame.mode = 'cinematic'; check(true, true);
  check(true, false, true);
  frame.weatherLayer = false; check(true, false);
  frame.weatherLayer = true;
  frame.env.night = 1; check(false, false);
  frame.env.night = 0;
  frame.env.cloud = 0.92; check(false, false);
  frame.env.cloud = 0.90; check(true, false);
  frame.env.cloud = 0.2; frame.env.rain = 0.8; check(false, false);
  light.wetDay = 1;
  check(false, false);
  render();
  assert.equal(draw('uWetDay').values.uWetDay, 1);
  frame.env.rain = 0; light.wetDay = 0;
  frame.env.sunDir.set(0, 1, 1).normalize(); check(true, false);
  frame.env.sunDir.set(0, 0.25, -1).normalize(); check(true, true);
  post.setSunRays(frame, light, false);
  assert.equal(post.effects.contactActive, false);
  const ortho = new THREE.OrthographicCamera();
  post.setCamera(ortho);
  assert.equal(post.needsDepth, false);
  post.setFocus(5, 6);
  frame.camera = ortho; check(false, false);
  post.setCamera(camera); check(false, false);
  frame.camera = camera; check(true, true);
  post.setSize(13, 17, 1);
  assert.equal(post.needsDepth, false);
  post.dispose();
});

test('half-size contact and quarter-size rays cover odd edges independently of native EASU output', () => {
  const { post, frame, light, render, draw, backing } = fixture();
  (post.debug.fsr as unknown as { singlePass: boolean }).singlePass = false;
  post.setUpscale(true, 2880, 1800);
  post.effects.rays = true;
  for (const [w, h, ratio, iw, ih, mw, mh] of [
    [1440, 900, 1.2, 1728, 1080, 864, 540], [1440, 900, 1.05, 1512, 945, 756, 473],
    [5, 3, 1, 5, 3, 3, 2], [1, 1, 0.85, 1, 1, 1, 1], [7, 5, 1.1, 7, 5, 4, 3],
  ]) {
    post.setSize(w, h, ratio);
    post.setSunRays(frame, light, false);
    post.setContactTargets([animal()], 1, [1], 1);
    render();
    assert.deepEqual([post.sceneTarget.width, post.sceneTarget.height], [iw, ih]);
    assert.deepEqual(draw('uTexel').values.uTexel, [1 / iw, 1 / ih]);
    assert.deepEqual(draw('uFlat').values.uCon0, easuConstants(iw, ih, 2880, 1800));
    for (const key of ['uCount', 'uTaps']) {
      const t = draw(key).target!;
      const size = key === 'uCount' ? [mw, mh] : [Math.ceil(iw / 4), Math.ceil(ih / 4)];
      assert.deepEqual([t.width, t.height, t.samples, t.depthBuffer, t.stencilBuffer, t.texture.generateMipmaps], [...size, 0, false, false, false]);
    }
    if (iw <= 7) assert.deepEqual(draw('uBounds').values.uBounds, [0, 0, mw, mh]);
  }
  backing.set(831, 541);
  post.setUpscale(true, 832, 542);
  render();
  assert.deepEqual(draw('uFlat').values.uCon0, easuConstants(7, 5, 831, 541));
  assert.deepEqual(draw('uSharp').values.uOutSize, [831, 541]);
  post.dispose();
});

test('framebuffer completeness selects RG16F or RGBA16F once for radiance and depth and rejects missing HDR support', () => {
  for (const complete of [true, false]) {
    const { post, frame, render, light, draw, probes } = fixture([complete, true]);
    post.effects.rays = true;
    for (const width of [800, 901]) {
      post.setSize(width, 500, 1);
      post.setSunRays(frame, light, false);
      render();
      const texture = draw('uTaps').target!.texture;
      assert.equal(texture.type, THREE.HalfFloatType);
      assert.equal(texture.format, complete ? THREE.RGFormat : THREE.RGBAFormat);
      assert.equal(texture.minFilter, THREE.LinearFilter);
      assert.equal(probes(), complete ? 1 : 2);
    }
    post.dispose();
  }
  assert.throws(() => fixture([false, false]), /HDR framebuffer/);
});

test('composer parity preserves read/write identity through tier, FXAA and FSR transitions', () => {
  const { post, draw, draws, render } = fixture();
  const { scenePass, gtao, bloom, exposure, output, fxaa, fsr } = post.debug;
  (fsr as unknown as { singlePass: boolean }).singlePass = false;
  assert.deepEqual([scenePass, gtao, bloom, exposure, output, fxaa, fsr].map(p => p.needsSwap), [true, false, false, false, true, true, true]);
  assert.equal(output, post.debug.gradePass);
  for (const quality of ['high', 'medium', 'low'] as const) for (const upscale of [false, true]) {
    post.setQuality(quality);
    post.setAoWeight(1);
    post.setUpscale(upscale, 2880, 1800);
    const low = quality === 'low';
    let first: Target | null = null;
    for (let i = 0; i < 2; i++) {
      render();
      const copy = draw('uBounds'), grade = draw('uFinal');
      assert.equal(draws[0].material, null);
      assert.equal(copy, draws[gtao.enabled ? 3 : 1]);
      assert.equal(post.sceneTarget.samples, low ? 0 : 4);
      assert.equal(gtao.enabled, quality === 'high');
      assert.equal(bloom.enabled, !low);
      assert.equal(fxaa.enabled, low);
      if (gtao.enabled) {
        assert.equal(draws[1].values.tDepth, post.sceneTarget.depthTexture);
        assert.equal(draws[1].material!.defines.SAMPLES, 4);
        assert.equal(draws[2].material!.defines.SAMPLES, 4);
        assert.equal(draws[2].values.tDiffuse, draws[1].target!.texture);
        assert.equal(copy.values.tAO, draws[2].target!.texture);
        assert.deepEqual([draws[2].target!.width, draws[2].target!.height], [864, 540]);
      }
      assert.equal(copy.values.uAoGain, gtao.enabled ? 0.75 : 0);
      assert.equal(grade.values.uBloomOn, low ? 0 : 1);
      if (!low) {
        const extract = draw('luminosityThreshold'), composite = draw('bloomStrength');
        assert.equal(extract.values.tDiffuse, copy.target!.texture);
        assert.equal(draws.indexOf(composite) - draws.indexOf(extract), 11);
        assert.equal(draws[draws.indexOf(draw('tSrc'))-1], composite);
        assert.equal(grade.values.tBloom, composite.target!.texture);
      } else assert.ok(grade.values.tBloom instanceof THREE.DataTexture);
      assert.equal(draws[draws.indexOf(grade)-1], draw('uFirst'));
      assert.equal(grade.values.tDiffuse, copy.target!.texture);
      assert.equal(grade.values.uFinal, Number(!upscale));
      assert.equal(grade.target === null, !upscale && !low);
      if (low) {
        const aa = draws[draws.indexOf(grade)+1];
        assert.equal(aa.values.tDiffuse, grade.target!.texture);
        assert.equal(aa.target, upscale ? copy.target : null);
      }
      if (upscale) {
        assert.equal(draw('uFlat').values.tInput, (low ? copy : grade).target!.texture);
        assert.equal(draw('uSharp').values.tInput, draw('uFlat').target!.texture);
      }
      assert.equal(draws.at(-1)!.target, null);
      if (i) assert.equal(first === copy.target, low === upscale);
      first = copy.target;
    }
  }
  post.dispose();
});

test('Smooth uncaps pacing, uses one filtered output pass, and restores size, AO and bloom', async () => {
  const pace = createPace(true);
  for (let i = 0; i < 64; i++) observeInterval(pace, 1000 / 120);
  for (let i = 0; i < 120; i++) assert.ok(shouldRender(pace, i * 1000 / 120, true));
  assert.equal(shouldRender(pace, 1000, true, false), false, 'cap hysteresis remains warm');
  const sizes = outputSizes(1440, 900, 2, SMOOTH_RATIO);
  const { post, render, draws, draw, compiled, material } = fixture();
  const { gtao, bloom, fxaa } = post.debug;
  post.setUpscale(sizes.fsr, sizes.nativeW, sizes.nativeH);
  post.setAoWeight(1);
  await post.prewarm();
  const smooth = material('uInputTexel');
  assert.ok(compiled.get(smooth)?.has(null));
  assert.equal((smooth.fragmentShader.match(/texture2D\(tInput/g) ?? []).length, 5);
  assert.doesNotMatch(smooth.fragmentShader, /texelFetch/);
  const version = smooth.version;
  for (const q of ['high', 'low', 'medium', 'high'] as const) {
    post.setSmoothMode(true);
    post.setQuality(q);
    post.setAoWeight(1);
    post.setSize(1440, 900, 1.2);
    assert.ok(post.smoothActive);
    assert.equal(post.activeSampleCount, 0);
    assert.deepEqual([gtao.enabled, bloom.enabled, fxaa.enabled, post.needsDepth], [false, false, false, false]);
    assert.deepEqual([post.sceneTarget.width, post.sceneTarget.height], [sizes.internalW, sizes.internalH]);
    render();
    const grade = draw('uFinal'), finish = draw('uInputTexel');
    assert.equal(grade.values.tDiffuse, post.sceneTarget.texture);
    assert.equal(grade.values.uFinal, 0);
    assert.equal(grade.values.uBloomOn, 0);
    assert.equal(finish.values.tInput, grade.target!.texture);
    assert.equal(grade.target!.texture.magFilter, THREE.LinearFilter);
    assert.deepEqual(finish.values.uInputTexel, [1 / 1440, 1 / 900]);
    assert.equal(finish.target, null);
    assert.equal(draws.at(-1), finish);
    assert.equal(draws.filter(d => 'tInput' in d.values).length, 1);
    assert.equal(smooth.version, version);
    post.setSmoothMode(false);
    assert.equal(post.activeSampleCount, q === 'low' ? 0 : 4);
    assert.deepEqual([gtao.enabled, bloom.enabled, fxaa.enabled], [q === 'high', q !== 'low', q === 'low']);
    assert.deepEqual([post.sceneTarget.width, post.sceneTarget.height], [1728, 1080]);
    render();
    assert.equal(draw('uInputTexel').values.tInput, (q === 'low' ? draw('uBounds') : draw('uFinal')).target!.texture);
    (post.debug.fsr as unknown as { singlePass: boolean }).singlePass = false;
    render();
    assert.equal(draw('uSharp').values.tInput, draw('uFlat').target!.texture);
    (post.debug.fsr as unknown as { singlePass: boolean }).singlePass = true;
  }
  post.dispose();
});

test('settled RTS feeds the raw resolve to extract, meter and grade without a full-size copy or stale swap', () => {
  const { post, camera, draw, draws, render } = fixture();
  post.setCamera(new THREE.OrthographicCamera(-80, 80, 50, -50, 1, 1400));
  for (const upscale of [false, true]) for (const quality of ['high', 'low', 'medium', 'high'] as const) {
    post.setQuality(quality);
    post.setUpscale(upscale, 2880, 1800);
    post.setAoWeight(0.01);
    render();
    assert.equal(draws.some(d => 'uAoGain' in d.values), false);
    assert.equal(draw('tSrc').values.tSrc, post.sceneTarget.texture);
    if (quality !== 'low') assert.equal(draw('luminosityThreshold').values.tDiffuse, post.sceneTarget.texture);
    assert.equal(draw('uFinal').values.tDiffuse, post.sceneTarget.texture);
    assert.equal(draws.slice(1).some(d => d.target === post.sceneTarget), false);
    assert.equal(draws.at(-1)!.target, null);
  }
  post.setAoWeight(0.02);
  render();
  near(Number(draw('uAoGain').values.uAoGain), 0.015);
  assert.equal(draw('uFinal').values.tDiffuse, draw('uAoGain').target!.texture);
  post.setCamera(camera);
  post.setAoWeight(0);
  post.setFocus(8, 4);
  render();
  assert.equal(draw('luminosityThreshold').values.tDiffuse, draw('uAoGain').target!.texture);
  const shader = draw('uFinal').material!.fragmentShader;
  assert.match(shader, /if \(uBloomOn > 0\.5\) src\.rgb \+= texture\(tBloom, vUv\)\.rgb;/);
  assert.match(shader, /acc \+= texture\(tDiffuse, vUv \+ o\)\.rgb \* w;/);
  assert.ok(shader.indexOf('src.rgb = acc / wsum') < shader.indexOf('src.rgb *= meter.r'));
  assert.ok(shader.indexOf('texture(tBloom, vUv)') < shader.indexOf('src.rgb *= meter.r'));
  post.dispose();
});

test('the overlay inherits grade depth and destination before upscale, FXAA or native present', async () => {
  const { renderer, post, camera, render, draws, draw, material } = fixture();
  renderer.autoClear = true;
  let calls = 0;
  let activeCamera: THREE.Camera = camera;
  post.setAfterDofOverlay((r, cam) => {
    ++calls;
    assert.equal(cam, activeCamera);
    assert.equal(r, renderer);
    assert.equal(r.autoClear, false);
    const grade = draw('uFinal');
    assert.equal(grade, draws.at(-1));
    assert.equal(grade.target, r.getRenderTarget());
    assert.equal(grade.values.tDepth, post.sceneTarget.depthTexture);
    assert.equal(grade.material!.depthFunc, THREE.AlwaysDepth);
    assert.ok(grade.material!.depthWrite && grade.material!.depthTest);
    assert.equal(grade.values.uOverlay, 1);
    assert.match(grade.material!.fragmentShader, /gl_FragDepth = d/);
  });
  await post.prewarm();
  assert.equal(calls, 0);
  assert.equal(post.needsDepth, true);
  post.setFocus(6, 4);
  post.setUpscale(true, 2880, 1800);
  render();
  assert.equal(draw('uInputTexel').values.tInput, draw('uFinal').target!.texture);
  assert.equal(renderer.autoClear, true);
  post.setUpscale(false, 1440, 900);
  render();
  assert.equal(draw('uFinal').target, null);
  activeCamera = new THREE.OrthographicCamera();
  post.setCamera(activeCamera);
  post.setQuality('low');
  render();
  assert.equal(draws.at(-1)!.values.tDiffuse, draw('uFinal').target!.texture);
  post.setAfterDofOverlay(null);
  assert.equal(post.needsDepth, false);
  render();
  assert.equal(calls, 3);
  assert.equal(material('uFinal').depthWrite, false);
  post.dispose();
});

test('explicit tone mapping choices made by the harness survive prewarm and grading', async () => {
  for (const [curve, define] of [[THREE.ACESFilmicToneMapping, 'ACES_FILMIC_TONE_MAPPING'], [THREE.AgXToneMapping, 'AGX_TONE_MAPPING'], [THREE.NeutralToneMapping, 'NEUTRAL_TONE_MAPPING']] as const) {
    const { renderer, post, render, material } = fixture();
    renderer.toneMapping = curve;
    await post.prewarm();
    render();
    assert.ok(define in material('uFinal').defines);
    post.dispose();
  }
});

test('warm-up primes grade defines, registers all destinations and disposes each live resource once', async () => {
  const { post, renderer, material, frame, camera, light, compiled, initialized, render, draw } = fixture();
  const before = renderer.getRenderTarget();
  post.setFocus(5, 6);
  await post.prewarm();
  assert.equal(renderer.getRenderTarget(), before);
  assert.deepEqual([renderer.getActiveCubeFace(), renderer.getActiveMipmapLevel()], [2, 1]);
  const grade = material('uFinal');
  assert.ok('NEUTRAL_TONE_MAPPING' in grade.defines && 'SRGB_TRANSFER' in grade.defines);
  assert.equal(grade.uniforms.tDiffuse.value, null);
  assert.equal(grade.uniforms.uDofK.value, 6);
  assert.equal(initialized.size, 26);
  const materials = post.materials();
  assert.equal(materials.length, 21);
  assert.equal(compiled.size, materials.length);
  const variants = materials.filter(m => m instanceof THREE.ShaderMaterial && 'PERSPECTIVE_CAMERA' in m.defines && 'SAMPLES' in m.defines);
  assert.equal(variants.length, 2);
  assert.deepEqual(compiled.get(variants[0]), compiled.get(variants[1]));
  const samplerCounts = materials.map(m => {
    assert.ok(m instanceof THREE.ShaderMaterial);
    return [...m.fragmentShader.matchAll(/uniform\s+(?:highp\s+)?sampler2D(?:Shadow)?\s+([^;]+);/g)]
      .reduce((n, match) => n + match[1].split(',').length, 0);
  });
  // Contact 2, shaft march 3, shaft resolve 2 (current + history): post passes stay far below the 12-sampler cap.
  assert.deepEqual(samplerCounts, [2, 3, 2, 4, 3, 3, 4, 1, 1, 1, 1, 1, 1, 5, 1, 2, 5, 1, 1, 1, 1]);
  const snapshot = () => materials.map(m => {
    assert.ok(m instanceof THREE.ShaderMaterial);
    return [m.version, m.fragmentShader, m.vertexShader, JSON.stringify(m.defines)];
  });
  const warm = snapshot();
  for (const m of [grade, materials.find(m => m.name === 'FXAAShader')!]) {
    const targets = compiled.get(m)!;
    assert.equal(targets.size, 2);
    assert.ok(targets.has(null));
  }
  post.setCamera(new THREE.OrthographicCamera());
  post.setQuality('low'); render();
  assert.equal(draw('uFirst').values.uFirst, 1);
  post.setCamera(camera);
  post.setQuality('high');
  post.setSunRays(frame, light, false);
  post.setContactTargets([animal()], 1, [1], 1);
  const fallback = material('uCount').uniforms.tKeyShadow.value;
  post.effects.rays = true;
  post.effects.taps = 32;
  post.setUpscale(true, 2880, 1800);
  render();
  assert.deepEqual(snapshot(), warm);
  assert.equal(draw('uFirst').values.uFirst, 0);
  const resources = new Set<THREE.Material | THREE.Texture | Target>(materials);
  for (const key of ['uCount', 'uTaps', 'uHistoryValid']) {
    const { target, material: shader } = draw(key);
    assert.ok(target && shader && compiled.get(shader)?.has(target));
    assert.ok(initialized.has(target));
    resources.add(target);
  }
  resources.add(fallback);
  assert.equal(draw('uCount').values.tKeyShadow, light.key.shadow.map!.depthTexture);
  const disposed = new Map();
  for (const r of resources) r.addEventListener('dispose', () => disposed.set(r, (disposed.get(r) ?? 0) + 1));
  post.dispose();
  for (const r of resources) assert.equal(disposed.get(r), 1, r.constructor.name);
});

test('contact reference rejects unsupported edges, self hits and blockers beyond the 30 cm trace', () => {
  const { post, material } = fixture();
  const shader = material('uCount').fragmentShader;
  assert.match(shader, /delta <= 0\.005 \|\| delta >= 0\.040/);
  assert.match(shader, /dot\(v, v\) > 0\.09/);
  assert.match(shader, /!supported\(b, zb, p\)/);
  const accept = (separation: number, delta: number, offset: number, neighbors: number[], clear = false) => {
    const support = neighbors.map(d => Math.abs(d - 5) <= 0.025);
    return !clear && separation >= 0.01 && separation <= 0.30 && offset > 0.005
      && delta > 0.005 && delta < 0.040 && (support[0] || support[1]) && (support[2] || support[3]);
  };
  const plane = [5, 5, 5, 5];
  assert.ok(accept(0.10, 0.015, 0.02, plane));
  assert.ok(!accept(0.10, 0.015, 0.02, plane, true));
  assert.ok(!accept(0, 0.015, 0.02, plane));
  assert.ok(!accept(0.10, 0.015, 0, plane));
  assert.ok(!accept(0.10, 0.015, 0.02, [5, 5, 10, 10]));
  assert.ok(!accept(0.301, 0.015, 0.02, plane));
  for (const delta of [0.005, 0.040]) assert.ok(!accept(0.10, delta, 0.02, plane));

  const copy = material('uContactGain').fragmentShader;
  assert.match(copy, /tap\.b < 0\.5 \|\| error >= eps/);
  assert.match(copy, /gl_FragColor\.rgb = src\.rgb/);
  const oddPixel = (taps: number[][]) => {
    const supported = taps.filter(([, z, valid]) => valid && Math.abs(z - 5) < 0.025);
    return supported.length ? supported.reduce((sum, [hit]) => sum + hit, 0) / supported.length : 0;
  };
  near(oddPixel([[0,5,1], [1,5,1], [0.25,5,1], [0.75,5,1]]), 0.5);
  near(oddPixel([[0,5,1], [1,6,1], [0.25,5,1], [0.75,5,0]]), 0.125);
  near(oddPixel([[1,6,1], [1,5,0]]), 0);
  post.dispose();
});

test('shaft march terminates at scene depth, falls back to canopy light outside the PCF frustum and preserves thin foreground', () => {
  const { post, material } = fixture();
  const march = material('uTaps').fragmentShader;
  assert.match(march, /sampler2DShadow tKeyShadow/);
  assert.match(march, /min\(z, 50\.0\)/);
  assert.match(march, /mix\(start, endZ, \(float\(i\) \+ jitter\) \* inv\)/);
  assert.match(march, /fract\(uJitter \+ 52\.9829189/);
  // Inside the fitted box the sharpened PCF visibility takes over from the canopy fallback at the box edge.
  assert.match(march, /if \(edge > 0\.0\) \{[\s\S]*textureLod\(tKeyShadow, q[\s\S]*smoothstep\(0\.0, 0\.035, edge\)/);
  assert.match(march, /float lit = canopyOpen\(air\.y\);/);
  assert.match(march, /if \(margin <= 0\.0\) return vec2\(0\.55 \* thin, above\);[\s\S]*smoothstep\(0\.0, 12\.0, margin\)/);
  assert.match(march, /sum \+= lit \* air\.x \* transmit;/);
  assert.match(march, /sum \* inv \* phase\(/);
  for (const taps of [8, 10, 12, 24, 32] as const) {
    post.effects.taps = taps;
    assert.equal(post.effects.taps, taps);
    const n: number = material('uTaps').uniforms.uTaps.value;
    assert.equal(n, taps === 24 ? 10 : taps === 32 ? 12 : taps);
    for (const end of [15.01, 30, 50]) for (let i = 0; i < n; i++) {
      const t: number = 15 + (end - 15) * (i + 0.999) / n;
      assert.ok(t >= 15 && t < end);
    }
  }
  // Both phase lobes are normalized, so their blend is too, and it stays forward-peaked.
  const hg = (mu: number, g: number) => (1 - g*g) * 0.07957747155 / (1 + g*g - 2*g*mu)**1.5;
  const phase = (mu: number) => (1 - SHAFT_PHASE.tightWeight) * hg(mu, SHAFT_PHASE.broad) + SHAFT_PHASE.tightWeight * hg(mu, SHAFT_PHASE.tight);
  let energy = 0;
  for (let i = 0; i < 65536; i++) energy += phase((i + 0.5) / 32768 - 1) * Math.PI / 16384;
  near(energy, 1, 1e-4);
  assert.ok(phase(1) > phase(0.9) && phase(0.9) > phase(0) && phase(0) > phase(-1));
  assert.match(march, new RegExp(`phaseHG\\(cosine, ${SHAFT_PHASE.broad.toFixed(2)}\\)`));
  const grade = material('uRayGain').fragmentShader;
  assert.match(grade, /1\.0 - smoothstep\(0\.025, 0\.10, dz\)/);
  assert.match(grade, /sum \/ max\(weights, 0\.05\)/);
  const weight = (z: number, depth: number) => 1 - THREE.MathUtils.smoothstep(Math.abs(depth-z) / Math.min(depth,z), 0.025, 0.10);
  near(weight(20, 9000), 0);
  near(weight(20, 20.25), 1);
  assert.match(grade, /air \* bilateralRays\(z\)/);
  assert.match(grade, /max\(z - 15\.0, 0\.0\) \/ 25\.0/);
  assert.ok(grade.indexOf('src.rgb += uRayColor') < grade.indexOf('src.rgb *= meter.r'));
  const air = (z: number) => 1 - Math.exp(-((Math.max(0, z - 15) / 25) ** 2));
  near(air(15), 0);
  near(air(40), 1 - Math.exp(-1));
  near(air(Infinity), 1);
  const resolve = material('uReproject');
  assert.equal(resolve.uniforms.uFeedback.value, SHAFT_FEEDBACK);
  post.dispose();
});

test('setBloomSuppressed toggles bloom execution and uBloomOn without breaking quality state', () => {
  const { post, render, draw } = fixture();
  render();
  assert.equal(post.debug.bloom.enabled, true);
  assert.equal(draw('uBloomOn').values.uBloomOn, 1);
  post.setBloomSuppressed(true);
  render();
  assert.equal(post.debug.bloom.enabled, false);
  assert.equal(draw('uBloomOn').values.uBloomOn, 0);
  post.setBloomSuppressed(false);
  render();
  assert.equal(post.debug.bloom.enabled, true);
  assert.equal(draw('uBloomOn').values.uBloomOn, 1);
  post.dispose();
});

test('single-pass warms a one-pixel EASU destination and tracks native size through mode changes', async () => {
  const { post, render, backing, material, draw, initialized, compiled } = fixture();
  post.setUpscale(true, 2880, 1800);
  await post.prewarm();
  const target = [...compiled.get(material('uFlat'))!][0]!;
  assert.ok(initialized.has(target));
  assert.deepEqual([target.width, target.height], [1, 1]);
  backing.set(2600, 1680);
  post.setUpscale(true, 2600, 1680);
  assert.deepEqual([target.width, target.height], [1, 1]);
  post.setSinglePass(false);
  render();
  assert.equal(draw('uFlat').target, target);
  assert.deepEqual([target.width, target.height], [2600, 1680]);
  assert.deepEqual(draw('uFlat').values.uCon0, easuConstants(1728, 1080, 2600, 1680));
  post.setSinglePass(true);
  assert.deepEqual([target.width, target.height], [1, 1]);
  post.dispose();
});

test('strategy zoom and opt-in close detail preserve the return band and quality recovery', () => {
  let far = false;
  assert.deepEqual([59, 60, 58, 55, 54.9, 58].map(h => far = farStrategyView(far, false, h)),
    [false, true, true, true, false, false]);
  assert.equal(farStrategyView(true, true, 90), false);
  for (const height of [undefined, NaN, Infinity]) assert.equal(farStrategyView(true, false, height), false);
  assert.equal(closeViewRatio(1, true), 1);
  assert.equal(closeViewRatio(1, false, true), 1);
  assert.equal(closeViewRatio(HIGH_STEP_RATIO, true, true), HIGH_STEP_RATIO);
  assert.equal(closeViewRatio(1, true, true), 1.05);
});

test('lightning and dusk lift bloom suppression while the far latch holds, and never move the latch', () => {
  let far = farStrategyView(false, false, 61);
  for (const [h, daylight, flash, bloomOff] of [[57, 1, 0, true], [57, 0.2, 0, false], [56, 1, 0.5, false], [55, 1, 0, true]] as const) {
    far = farStrategyView(far, false, h);
    assert.equal(far, true, `${h} m stays far`);
    assert.equal(farBloomSuppressed(far, daylight, flash), bloomOff, `${h} m, daylight ${daylight}, flash ${flash}`);
  }
  far = farStrategyView(far, false, 54.9);
  assert.equal(farBloomSuppressed(far, 1, 0), false, 'below 55 m bloom returns by day');
  assert.equal(farBloomSuppressed(farStrategyView(true, true, 200), 1, 0), false, 'perspective resets the latch');
});

test('2× requires matching colour and depth support and changes the shared crown coverage steps', () => {
  const { post, scene, renderer } = fixture();
  const u = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  const m = patchMaterial(new THREE.MeshStandardMaterial({ alphaToCoverage: true }), u, { wind: 'crown' });
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), m);
  mesh.name = 'crowns-0';
  scene.add(mesh);
  let depth = [4];
  Object.assign(renderer.getContext(), { RGBA16F: 1, DEPTH_COMPONENT32F: 2,
    getInternalformatParameter: (_: number, f: number) => f === 1 ? [4, 2] : depth });
  post.setMsaaSamples(2);
  assert.deepEqual([post.activeSampleCount, post.envCoverage], [4, 1]);
  depth = [4, 2];
  post.setMsaaSamples(2);
  assert.deepEqual([post.activeSampleCount, post.envCoverage], [2, 2]);
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} as Record<string, THREE.IUniform>, defines: {} };
  Reflect.apply(m.onBeforeCompile, m, [shader, renderer]);
  assert.equal(shader.uniforms.uEnvCoverage, u.uEnvCoverage);
  // The two/four-step choice lives in the shared crown branch (no per-material string patch, no extra program key).
  assert.ok(shader.fragmentShader.includes('if (uEnvCoverage > 0.5) sampleCount = uEnvCoverage > 1.5 ? 2.0 : 4.0;'));
  assert.ok(!m.customProgramCacheKey().includes('coverage-samples'));
  const key = m.customProgramCacheKey();
  post.setSmoothMode(true);
  assert.deepEqual([post.activeSampleCount, post.envCoverage], [0, 0]);
  post.setSmoothMode(false);
  assert.equal(post.activeSampleCount, 2);
  post.setQuality('low');
  assert.equal(post.envCoverage, 0);
  post.setQuality('high');
  post.setMsaaSamples(4);
  assert.equal(post.envCoverage, 1);
  assert.equal(m.customProgramCacheKey(), key);
  post.dispose();
});
