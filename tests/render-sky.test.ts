/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { GTAOShader } from 'three/addons/shaders/GTAOShader.js';
import { createSky, compatibleShadowProjection, lightMatte } from '../src/render/env/sky';
import { createWeather } from '../src/render/env/weather';
import { aoFarFade } from '../src/render/env/post';
import { BLOOM_THRESHOLD, OVERVIEW_MATTE, Owner, createEnvState, createSharedUniforms, readEnvironment, type EnvFrame } from '../src/render/env/shared';
import type { World } from '../src/types';

// Stage W2 (docs/staging/w2-bloom-sky.md): the sky's bloom guard, the one horizon colour, the dome's floor and the far
// fade of ambient occlusion. No GPU here: these read the shader text the rig builds and the uniforms it sets, with a
// renderer that draws nothing. What the picture looks like is checked by screenshots, not by this file.

const luma = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/** A sky rig, a renderer that draws nothing, and what the sky's uniforms held each time the image-based light was drawn. */
function makeRig(bounce?: THREE.Vector4, shadowVis?: { value: number }) {
  const uniforms = createSharedUniforms(new THREE.Texture(), new THREE.Texture());
  if (shadowVis) Object.assign(uniforms, { uShadowVis: shadowVis });
  if (bounce) Object.assign(uniforms, { uCanopyBounce: { value: bounce } });
  else Reflect.deleteProperty(uniforms, 'uCanopyBounce');
  const rig = createSky(uniforms, new Owner());
  const u = (rig.sky.material as THREE.ShaderMaterial).uniforms;
  const ibl: { disc: number; ceil: number; dome: number; overview: number; shared: number; overcast: THREE.Color }[] = [];
  const nothing = () => undefined;
  const renderer = {
    xr: { enabled: false }, autoClear: true, toneMapping: THREE.NoToneMapping, toneMappingExposure: 1,
    state: { buffers: { depth: { getReversed: () => false } } },
    getRenderTarget: () => null, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, getClearColor: (c: THREE.Color) => c, getClearAlpha: () => 1,
    setRenderTarget: nothing, setClearColor: nothing, compile: nothing, clear: nothing, clearDepth: nothing,
    render(scene: THREE.Object3D) {
      // The image-based light is drawn from a private scene that holds a second mesh with the sky's material.
      if ((scene as THREE.Scene).isScene && (scene.children[0] as THREE.Mesh | undefined)?.material === rig.sky.material) ibl.push({ disc: u.showSunDisc.value, ceil: u.uSkyCeil.value, dome: u.uDome.value, overview: u.uOverview.value, shared: uniforms.uOverviewWeight.value, overcast: (u.uOvercastColor.value as THREE.Color).clone() });
    },
  } as unknown as THREE.WebGLRenderer;
  const scene = new THREE.Scene();
  const env = createEnvState();
  const frame: EnvFrame = { dt: 1 / 60, elapsed: 0, camera: new THREE.PerspectiveCamera(), target: new THREE.Vector3(), env, quality: 'high', mode: 'close', weatherLayer: false, pixelWorld: 0.01 };
  /** One frame at an hour of 28 September with the given weather (the harness's path: readEnvironment, then the rig). */
  const at = (hour: number, weather: { moonPhase?: number; cloud?: number; rain?: number; humidity?: number } = {}, perspective = true) => {
    const world = { hour, environment: { dayOfYear: 271, weather: 'clear', cloud: 0.27, rain: 0, humidity: 0.8, moonPhase: 0, ...weather } } as unknown as World;
    readEnvironment(world, env, 1, frame.elapsed, true);   // first = true with a whole second: weather is taken at once, not eased in
    assert.ok(Math.abs(env.cloud - world.environment.cloud) < 1e-9 && Math.abs(env.rain - world.environment.rain) < 1e-9, 'the weather asked for is the weather drawn');
    frame.elapsed += 10;   // past the 1.5 s the rig waits between two renders of the image-based light
    rig.update(frame, renderer, scene, perspective);
    return THREE.MathUtils.radToDeg(env.sunAltitude);
  };
  return { rig, u, ibl, env, at, uniforms, renderer, scene, frame };
}

const HOURS: [string, number, { cloud?: number; rain?: number; humidity?: number }][] = [
  ['before sunrise', 6.45, {}], ['sunrise in mist', 7.05, { humidity: 1 }], ['morning', 10, {}], ['noon', 12.6, {}], ['low sun', 18.35, {}],
  ['twilight', 19.2, {}], ['night', 21.5, {}], ['overcast noon', 12.6, { cloud: 0.92 }], ['rain', 15, { cloud: 0.95, rain: 0.8 }], ['rainy night', 21.5, { cloud: 0.95, rain: 0.8 }],
];

test('the sky shader ends on the bloom guard, and three\'s sky still has the lines it hangs on', () => {
  const { rig } = makeRig();
  const fs = (rig.sky.material as THREE.ShaderMaterial).fragmentShader;
  assert.ok(!fs.includes('gl_FragColor = vec4( texColor, 1.0 );'), 'three\'s output line was replaced');
  assert.ok(fs.indexOf('uniform float uSkyCeil') > 0 && fs.indexOf('uniform float uSkyCeil') < fs.indexOf('void main() {'), 'the uniforms went in before main');
  const guard = fs.lastIndexOf('col = skyShoulder( col, mix( uSkyCeil, uDiscCeil, sundisc ) );'), out = fs.lastIndexOf('gl_FragColor = vec4( col, 1.0 );');
  assert.ok(guard > 0 && out > guard, 'the guard and the output are there, in that order');
  // A sky term added after the guard could pass the bloom threshold again (the white-out facing a low sun). The one
  // exception is the survey surround: a mix toward the lit overview matte, which stays far under the threshold (tested
  // below), so the mix of two values under it cannot pass it.
  const between = fs.slice(fs.indexOf(';', guard) + 1, out).replace(/\/\/[^\n]*/g, '').trim();
  assert.equal(between, 'if ( uOverview > 0.0 ) col = mix( col, uOverviewMatte, uOverview );', 'only the matte mix between the guard and the output');
  assert.equal(fs.split('skyShoulder(').length, 3, 'one definition and one use');
});

test('the dome\'s ceiling is under the bloom threshold with room for sun shafts, and the sun\'s disc is over it', () => {
  const { u, at } = makeRig();
  at(18.35);
  assert.ok(u.uSkyCeil.value + 0.1 < BLOOM_THRESHOLD, `ceiling ${u.uSkyCeil.value} against threshold ${BLOOM_THRESHOLD}`);
  assert.ok(u.uSkyCeil.value > 1, 'the ceiling leaves the day sky its range');
  assert.ok(u.uDiscCeil.value > BLOOM_THRESHOLD && u.uDiscCeil.value <= 100, 'the disc still blooms, at a bounded value');
});

test('fog, the dome\'s lowest band and the overcast dome are one colour at every hour and in every weather', () => {
  const { rig, u, at } = makeRig();
  let share = NaN;
  for (const [name, hour, weather] of HOURS) {
    at(hour, weather);
    const fog = rig.fog.color, band = u.uHorizon.value as THREE.Color, overcast = u.uOvercastColor.value as THREE.Color;
    assert.ok(fog.r > 0 && fog.g > 0 && fog.b > 0, `${name}: a fog colour`);
    assert.deepEqual([band.r, band.g, band.b], [fog.r, fog.g, fog.b], `${name}: the band is the fog colour`);
    assert.ok(fog.equals(rig.fogColor), `${name}: the rig reports the same colour`);
    // The overcast dome is one fixed share of the fog colour, the same in the three channels.
    const k = [overcast.r / fog.r, overcast.g / fog.g, overcast.b / fog.b];
    assert.ok(Math.abs(k[0] - k[1]) < 1e-6 && Math.abs(k[1] - k[2]) < 1e-6, `${name}: same hue (${k.join(', ')})`);
    if (Number.isNaN(share)) share = k[0];
    assert.ok(Math.abs(k[0] - share) < 1e-6, `${name}: same share (${k[0]} against ${share})`);
  }
  assert.ok(share > 0.25 && share <= 1, `the overcast dome is never brighter than the haze (${share})`);
});

test('the dome\'s floor is a white card under the rig\'s sky light: none at night, and never under the card by day or in twilight', () => {
  const { rig, u, env, at } = makeRig();
  for (const [name, hour, weather] of HOURS) {
    const alt = at(hour, weather);
    const floor = luma(u.uSkyFloor.value as THREE.Color);
    assert.ok(Number.isFinite(floor) && floor >= 0, `${name}: finite (${floor})`);
    // No lightning in these frames, so the hemisphere light's intensity is the sky light alone.
    const card = (1 - env.night) * luma(rig.hemi.color) * rig.hemi.intensity / Math.PI;
    const sunlitCard = card + luma(rig.key.color) * rig.key.intensity / Math.PI;
    assert.ok(floor >= card - 1e-9, `${name}: floor ${floor} against a card under the sky light ${card}`);
    assert.ok(floor <= sunlitCard + 1e-9, `${name}: floor ${floor} is no more than a card in full sun ${sunlitCard}`);
    if (alt < -12) assert.equal(floor, 0, `${name}: the night dome is left alone`);
  }
  // The review's worst case: sun just under the horizon, forest still lit by the sky.
  const alt = at(19.2);
  assert.ok(alt < 0 && alt > -6, `twilight frame (sun at ${alt})`);
  assert.ok(luma(u.uSkyFloor.value as THREE.Color) > 0.02, 'twilight has a floor');
});

test('the band widens in rain and dawn mist, and the mountain is hidden in rain and under overcast', () => {
  const { u, at } = makeRig();
  at(12.6);
  const clear = u.uHorizonBand.value;
  assert.equal(u.uMountain.value, 1, 'clear noon shows the mountain');
  at(12.6, { cloud: 0.92 });
  assert.equal(u.uMountain.value, 0, 'hidden under overcast');
  assert.equal(u.uHorizonBand.value, clear, 'cloud alone does not widen the band');
  at(15, { cloud: 0.95, rain: 0.8 });
  assert.equal(u.uMountain.value, 0, 'hidden in rain');
  assert.ok(u.uHorizonBand.value > clear * 2, 'rain widens the band');
  at(15, { cloud: 0.3, rain: 0.3 });
  assert.equal(u.uMountain.value, 0, 'hidden in rain under a broken sky too');
  at(7.05, { humidity: 1 });
  assert.ok(u.uHorizonBand.value > clear * 1.5 && u.uHorizonBand.value < 0.5, 'dawn mist widens it');
  assert.equal(u.uMountain.value, 1, 'a clear dawn shows it');
});

test('the image-based light and the strategy view keep the dome they had', () => {
  const { u, ibl, at } = makeRig();
  at(12.6, { cloud: 0.92 });
  assert.ok(ibl.length > 0, 'the image-based light was drawn');
  for (const r of ibl) {
    assert.equal(r.disc, 0, 'no sun disc in it');
    assert.equal(r.dome, 0, 'no band, floor or mountain in it');
    assert.ok(r.ceil >= 1e5, 'the bloom guard is lifted for it');
  }
  const domeOvercast = (u.uOvercastColor.value as THREE.Color).clone();
  assert.ok(luma(ibl[0].overcast) < luma(domeOvercast), 'it keeps the old, darker overcast grey');
  // ... and everything is put back for the frame itself.
  assert.equal(u.showSunDisc.value, 1);
  assert.equal(u.uDome.value, 1);
  assert.ok(u.uSkyCeil.value < BLOOM_THRESHOLD);
  // Orthographic strategy view: the dome is only the backdrop round the map (held stage N4), so the new terms are off.
  ibl.length = 0;
  at(10, { cloud: 0.92 }, false);
  assert.equal(u.uDome.value, 0);
  assert.ok(Math.abs(luma(u.uOvercastColor.value as THREE.Color) - luma(ibl[0].overcast)) < 1e-9, 'the backdrop\'s overcast grey is the old one');
  assert.ok(u.uSkyCeil.value < BLOOM_THRESHOLD, 'the bloom guard stays on');
});

test('the far fade of ambient occlusion applies to the installed three', () => {
  const faded = aoFarFade(GTAOShader.fragmentShader);
  assert.ok(faded, 'three\'s GTAO shader still has the two lines the fade hangs on');
  assert.equal(faded.split('PERSPECTIVE_CAMERA == 1').length - GTAOShader.fragmentShader.split('PERSPECTIVE_CAMERA == 1').length, 2, 'two additions, both for perspective views only');
  assert.match(faded, /if \( - viewPos\.z > 2400\.0 \) \{ discard; return; \}/);
  assert.match(faded, /ao = mix\( ao, 1\.0, smoothstep\( 1200\.0, 2400\.0, - viewPos\.z \) \);/);
  assert.ok(faded.indexOf('discard; return; }\n\t\t\t#endif') < faded.indexOf('for (int i = 0; i < DIRECTIONS; ++i)'), 'far pixels leave before the sampling loop');
  assert.equal(aoFarFade('void main() { gl_FragColor = vec4( 1.0 ); }'), null, 'a shader without those lines is left alone');
});

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

test('fitted shadows cover the clipped slice and upstream canopy at the requested resolution', () => {
  const { rig, uniforms } = makeRig();
  const camera = new THREE.PerspectiveCamera(42, 1.6, 0.4, 9000);
  const target = new THREE.Vector3(4000, 3, -1800);
  camera.position.copy(target).add(new THREE.Vector3(0, 0, 10));
  const key = rig.key, sc = key.shadow.camera, dir = uniforms.uKeyDir.value;
  const ground = (x: number) => 2 + 0.03 * (x - target.x);
  const project = (p: THREE.Vector3) => p.clone().applyMatrix4(key.shadow.matrix);
  const inside = (p: THREE.Vector3) => {
    const q = project(p);
    assert.ok(q.toArray().every(v => v >= 0 && v <= 1), `outside shadow at ${p.toArray()} -> ${q.toArray()}`);
  };
  const fit = () => {
    rig.followShadowFitted(camera, target, 50, ground);
    key.updateMatrixWorld();
    key.shadow.updateMatrices(key);
  };
  rig.setShadowSize(2048);
  const t = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const k2 = t*t * (1 + camera.aspect**2), c = (50 + camera.near) * (1 + k2) / 2;
  const sphereWidth = 2 * Math.sqrt((50 - c)**2 + 50**2 * k2);
  for (const light of [[0, 0.15, 1], [0.6, 0.8, 0], [0, 1, 0]]) {
    dir.fromArray(light).normalize();
    fit();
    const span = Math.max(sc.right - sc.left, sc.top - sc.bottom);
    assert.equal(key.shadow.mapSize.x, 2048);
    assert.ok(span <= sphereWidth + 1, 'fit stays tight within the stable span padding');
    for (const z of [camera.near, 10, 30, 50]) for (const sx of [-1, 0, 1]) {
      const x = camera.position.x + sx * z * t * camera.aspect;
      for (const y of [Math.max(ground(x), camera.position.y - t*z), camera.position.y + t*z]) {
        inside(new THREE.Vector3(x, y, camera.position.z - z));
      }
    }
    inside(target.clone().addScaledVector(dir, 30 / dir.y));
    assert.ok(key.shadow.normalBias > 0 && key.shadow.bias < 0);
  }
  dir.set(0, 0.15, 1).normalize();
  fit();
  assert.ok(sc.top - sc.bottom < 32, 'clip intersections remove the unseen below-ground region');
  const before = project(target), bias = key.shadow.normalBias, depthBias = key.shadow.bias;
  camera.position.x += 0.04;
  camera.rotation.y = 1e-5;
  fit();
  const after = project(target);
  for (const d of [after.x - before.x, after.y - before.y]) near(d * 2048, Math.round(d * 2048));
  rig.setShadowSize(1024);
  fit();
  near(key.shadow.normalBias, 2 * bias);
  near(key.shadow.bias, 2 * depthBias);
  rig.setShadowSize(2560);
  camera.fov = 63; camera.aspect = 2; camera.updateProjectionMatrix();
  fit();
  assert.equal(key.shadow.mapSize.x, 2560, 'wide lenses never promote an explicitly requested debug size');
  rig.followShadow(target, 42);
  assert.deepEqual([sc.left, sc.top, sc.near, sc.far, key.shadow.mapSize.x], [-42, 42, 1, 420, 2560]);
  assert.deepEqual([key.shadow.normalBias, key.shadow.bias], [0.06, -0.00025]);
});

test('receiver fit respects a shifted lens, short far plane and orthographic bounds', () => {
  const { rig, uniforms } = makeRig();
  uniforms.uKeyDir.value.set(0, 1, 0);
  const target = new THREE.Vector3(0, 1, -5);
  for (const cam of [new THREE.PerspectiveCamera(40, 1.5, 0.4, 12), new THREE.OrthographicCamera(-4, 4, 3, -3, 0.1, 12)]) {
    cam.position.y = 1;
    cam.setViewOffset(900, 600, 80, 30, 900, 600);
    rig.followShadowFitted(cam, target, 50, () => NaN);
    const { key } = rig;
    key.updateMatrixWorld();
    key.shadow.updateMatrices(key);
    assert.ok(key.shadow.camera.top < 8);
    for (const x of [-1, 1]) for (const z of [-1, 1]) {
      const q = new THREE.Vector3(x, 0, z).unproject(cam).applyMatrix4(key.shadow.matrix);
      assert.ok(q.toArray().every(v => v >= 0 && v <= 1));
    }
  }
});

test('storm shadows fade with frame dt in both projections and unfreeze before a source change or clearing', () => {
  for (const perspective of [true, false]) {
    const shared = { value: -1 };
    const { rig, frame, at } = makeRig(undefined, shared);
    if (!perspective) { frame.mode = 'rts'; frame.camera = new THREE.OrthographicCamera(); }
    assert.deepEqual([rig.keySource, rig.shadowVis, shared.value, rig.shadowTarget, rig.shadowFrozenOK], ['sun', 1, 1, 1, false]);
    const storm = { cloud: 1, rain: 0.9 };
    frame.dt = 0.6;
    at(10, storm, perspective);
    near(rig.shadowTarget, 0);
    near(rig.shadowVis, Math.exp(-1));
    near(rig.key.shadow.intensity, rig.shadowVis);
    near(shared.value, rig.shadowVis);
    assert.equal(rig.shadowFrozenOK, false);
    frame.dt = -1;
    at(10, storm, perspective);
    near(rig.shadowVis, Math.exp(-1));
    frame.dt = 1.5;
    at(10, storm, perspective);
    near(rig.shadowVis, Math.exp(-3.5));
    assert.equal(rig.shadowFrozenOK, true);
    frame.dt = 0.01;
    at(10, { cloud: Math.pow((1 - 0.227) / 0.85, 1 / 1.6) }, perspective);
    assert.ok(rig.shadowTarget > 0.04 && rig.shadowTarget < 0.06);
    assert.equal(rig.shadowFrozenOK, true, 'hold the dead band');
    at(21.5, { ...storm, moonPhase: 0.5 }, perspective);
    assert.equal(rig.keySource, 'moon');
    assert.equal(rig.shadowFrozenOK, false);
    at(21.5, { ...storm, moonPhase: 0.5 }, perspective);
    assert.equal(rig.shadowFrozenOK, true);
    at(21.5, { cloud: 0.25, moonPhase: 0.5 }, perspective);
    near(rig.shadowTarget, 1);
    assert.equal(rig.shadowFrozenOK, false);
    assert.ok(rig.shadowVis < 0.06, 'wake on target before the fade becomes visible');
    assert.equal(rig.key.castShadow, true);
    at(10, { cloud: 0.5 }, perspective);
    assert.equal(rig.keySource, 'sun');
    near(rig.shadowTarget, 1);
  }
});

test('shadow contrast uses the current hemisphere even under clear skies without the shared slot', () => {
  const { rig, at, env, frame, renderer, scene } = makeRig();
  at(21.5, { moonPhase: 0, cloud: 0 });
  near(rig.shadowTarget, 0);
  const fill = rig.hemi.intensity * luma(rig.hemi.color);
  env.moonLight = (0.085 / (1 - 0.085)) * fill / 0.95;
  rig.update(frame, renderer, scene, true);
  const contrast = rig.key.intensity / (rig.key.intensity + rig.hemi.intensity * luma(rig.hemi.color));
  assert.ok(contrast > 0.05 && contrast < 0.12);
  near(rig.shadowTarget, THREE.MathUtils.smoothstep(contrast, 0.05, 0.12));
  frame.dt = 4;
  env.moonLight = (0.058 / (1 - 0.058)) * fill / 0.95;
  rig.update(frame, renderer, scene, true);
  assert.equal(rig.keySource, 'moon');
  const faint = rig.key.intensity / (rig.key.intensity + rig.hemi.intensity * luma(rig.hemi.color));
  assert.ok(faint > 0.055 && faint < 0.06);
  assert.ok(rig.shadowTarget < THREE.MathUtils.smoothstep(faint, 0.05, 0.12));
  assert.equal(rig.shadowFrozenOK, true);
  for (const perspective of [true, false]) for (const moonPhase of [0.25, 0.5]) {
    at(21.5, { cloud: 0, moonPhase }, perspective);
    near(rig.keyIntensity, (perspective ? 0.95 : 0.7) * env.moonLight);
    near(rig.hemi.intensity, (0.45 + env.moonLight * 0.35) * (perspective ? 1.6 : 1));
    near(rig.shadowTarget, 1);
    assert.equal(rig.shadowFrozenOK, false);
  }
});

test('shaft suppression fades in both directions without changing shaders or rain budgets', () => {
  const { rig, uniforms, frame, at } = makeRig();
  at(8);
  frame.weatherLayer = true;
  const owner = new Owner();
  const ctx = { createRadialGradient: () => ({ addColorStop() {} }), fillRect() {} };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => ({ getContext: () => ctx }) } });
  try {
    const weather = createWeather(uniforms, [new THREE.Vector3()], 48, owner);
    const mesh = (name: string) => weather.group.getObjectByName(name) as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
    const shafts = mesh('sun-shafts'), rain = mesh('rain'), splashes = mesh('splashes');
    const intensity = shafts.material.uniforms.uIntensity, version = shafts.material.version;
    weather.update(frame);
    const full = intensity.value;
    assert.ok(full > 0 && shafts.visible);
    weather.suppressShafts(true);
    weather.update(frame);
    assert.ok(intensity.value > 0 && intensity.value < full);
    for (let i = 0; i < 40; ++i) weather.update(frame);
    assert.equal(intensity.value, 0);
    assert.equal(shafts.visible, false);
    weather.suppressShafts(false);
    weather.update(frame);
    assert.ok(intensity.value > 0 && intensity.value < full);
    for (let i = 0; i < 40; ++i) weather.update(frame);
    near(intensity.value, full);
    assert.equal(shafts.material.version, version);
    frame.env.rain = 1;
    weather.update(frame);
    assert.deepEqual([rain.geometry.instanceCount, splashes.geometry.instanceCount], [16000, 2600]);
    assert.equal(rain.material.uniforms.uGround, uniforms.uGround);
    assert.equal(rain.material.uniforms.uKeyDir, uniforms.uKeyDir);
    assert.equal(rain.material.forceSinglePass && splashes.material.forceSinglePass, true);
    const u = rain.material.uniforms, programs = [rain.material.version, splashes.material.version];
    weather.setLitRain(true, rig);
    Object.assign(frame.env, { cloud: 1, daylight: 1, flash: 0 });
    weather.update(frame);
    const storm = u.uColor.value.clone();
    assert.ok(storm.b > storm.g && storm.g > storm.r);
    frame.env.daylight = 0;
    weather.update(frame);
    near(luma(u.uColor.value), 0.25 * luma(storm));
    frame.env.flash = 1;
    weather.update(frame);
    const strike = u.uColor.value.clone().sub(storm.multiplyScalar(0.25));
    assert.ok(strike.b > strike.r && luma(strike) > 1);
    near(strike.g, 2 * rig.flash.color.g);
    frame.env.flash = 0;
    rig.hemi.color.setRGB(1, 0, 0);
    weather.update(frame);
    assert.ok(u.uColor.value.r > storm.r && u.uColor.value.b < storm.b);
    assert.equal(u.uKeyColor, uniforms.uKeyColor);
    assert.equal(splashes.material.uniforms.uWet, uniforms.uWet);
    assert.equal(splashes.material.uniforms.uLitRain.value, 1);
    assert.match(rain.material.vertexShader, /uKeyColor \* direct/);
    assert.match(splashes.material.fragmentShader, /cos\( 2\.0 \* angle.*rim/);
    assert.deepEqual([rain.geometry.instanceCount, splashes.geometry.instanceCount], [16000, 2600]);
    assert.deepEqual([rain.material.version, splashes.material.version], programs);
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
    owner.dispose();
  }
});

test('canopy light shares the supplied vector and has independent storage without the slot', () => {
  const shared = new THREE.Vector4();
  const a = makeRig(shared), b = makeRig();
  const local = b.rig.canopyBounce;
  assert.notEqual(shared, local);
  for (const v of [shared, local]) {
    assert.equal(v.w, 0);
    near(v.x * 0.2126 + v.y * 0.7152 + v.z * 0.0722, 1);
    assert.ok(v.y > v.x && v.x > v.z);
  }
  for (const [cloud, rain, wet] of [[0.95, 0.525, 0.5], [0.8, 0.8, 0.5], [0.8, 0.525, 0.25], [0.65, 1, 0], [0.95, 0, 0]]) {
    a.at(10, { cloud, rain });
    assert.equal(a.rig.canopyBounce, shared);
    near(a.rig.wetDay, wet);
    near(shared.w, 0.045 + 0.035 * wet);
    assert.equal(local.w, 0);
  }
  b.at(10, { cloud: 0.95, rain: 0.8 });
  assert.equal(b.rig.canopyBounce, local);
  near(local.w, 0.08);
  near(shared.w, 0.045);
});

test('wet daylight lifts only perspective sky light and preserves exposure targets and night fill', () => {
  const { rig, at, frame, renderer, env, uniforms } = makeRig();
  for (const [hour, cloud, rain, perspective, wet, w, hemi, target] of [
    [10, 0.27, 0, true, 0, 0.045, 0.75, 1.45],
    [10, 0.95, 0.8, true, 1, 0.080, 1.28142, 1.61878],
    [21.5, 0.27, 0, true, 0, 0, 0.72, 3],
    [21.5, 0.95, 0.8, true, 0, 0, 1.13904, 3.3492],
    [10, 0.95, 0.8, false, 0, 0, 1.1865, 1.3955],
    [10, 0.27, 0, true, 0, 0.045, 0.75, 1.45],
  ] as const) {
    const prior = rig.exposure;
    const alt = at(hour, { cloud, rain }, perspective);
    near(rig.wetDay, wet);
    near(rig.canopyBounce.w, w);
    near(rig.hemi.intensity, hemi);
    near(renderer.toneMappingExposure, prior + (target - prior) * (1 - Math.exp(-1.5 * frame.dt)));
    const strength = 0.72 * THREE.MathUtils.smoothstep(alt, -3.5, 3) + 0.28 * THREE.MathUtils.smoothstep(alt, 3, 22);
    near(rig.sunIntensity, 3.4 * strength * (1 - 0.85 * cloud ** 1.6) * (1 - rain * 0.35));
    if (hour === 10) {
      assert.ok(rig.sunColor.equals(rig.key.color));
      assert.ok(uniforms.uKeyDir.value.equals(env.sunDir));
    } else {
      near(uniforms.uFill.value.r, 0.0572);
      near(uniforms.uFill.value.g, 0.0726);
      near(uniforms.uFill.value.b, 0.0792);
    }
  }
  at(21.5, { moonPhase: 0.5 });
  assert.ok(rig.keyIntensity > 0);
  assert.equal(rig.sunIntensity, 0);
  assert.ok(uniforms.uKeyDir.value.equals(env.moonDir));
});

test('warm-up to frozen storm clock suppresses lightning flash while real-time advancement fires strikes', () => {
  const { rig, env, renderer, scene, frame } = makeRig();
  Object.assign(frame.env, { weather: 'storm', rain: 0.85, cloud: 0.98, lightningAt: -1 });
  frame.weatherLayer = true;
  // Warm-up update at elapsed=0 followed by frozen harness clock at t=5 (fallbackNextFlash defaults to 4).
  rig.update({ ...frame, dt: 0, elapsed: 0 }, renderer, scene, true);
  for (let i = 0; i < 6; i++) {
    rig.update({ ...frame, dt: 1 / 60, elapsed: 5 }, renderer, scene, true);
    assert.equal(env.flash, 0);
    assert.equal(rig.flash.intensity, 0);
  }
  // Consecutive real-time steps unlock both fallback storm lightning and sim strike flashes.
  let t = 5.25;
  let fallbackFired = false;
  for (; t <= 25; t += 0.25) {
    rig.update({ ...frame, dt: 0.25, elapsed: t }, renderer, scene, true);
    if (env.flash > 0) { fallbackFired = true; break; }
  }
  assert.ok(fallbackFired, 'fallback storm lightning should fire under advancing real time');
  for (let i = 0; i < 6; i++) {
    t += 0.25;
    rig.update({ ...frame, dt: 0.25, elapsed: t }, renderer, scene, true);
  }
  assert.equal(env.flash, 0);
  env.lightningAt = t + 0.05;
  rig.update({ ...frame, dt: 0.25, elapsed: t + 0.25 }, renderer, scene, true);
  assert.ok(env.flash > 0 && rig.flash.intensity > 0);
});

test('the matte is confined to the visible overview, including during an IBL refresh', () => {
  const { rig, at, u, ibl, frame, uniforms } = makeRig();
  const mapCamera = new THREE.OrthographicCamera(-600, 600, 400, -400);
  mapCamera.zoom = 0.1;
  frame.camera = mapCamera;
  rig.setOverviewWeight(2);
  at(10, {}, false);
  assert.equal(u.uOverview.value, 1);
  assert.equal(uniforms.uOverviewWeight.value, 1, 'the setter owns the one shared weight');
  assert.ok(rig.sky.scale.x >= Math.hypot(12000, 8000));
  rig.setOverviewWeight(0.25);
  at(10, {}, false);
  // field.ts already eases the weight: the sky and the map both see 0.25 (no second smoothstep to 0.15625).
  assert.equal(u.uOverview.value, 0.25);
  assert.equal(uniforms.uOverviewWeight.value, 0.25);
  assert.equal(rig.diagnostics.pmrem, 1);
  rig.refreshEnv();
  at(10, {}, false);
  assert.equal(rig.diagnostics.pmremReason, 'manual');
  at(12, {}, true);
  assert.equal(rig.sky.scale.x, 9000);
  assert.equal(u.uOverview.value, 0);
  at(12, { cloud: 1 }, false);
  assert.deepEqual(rig.diagnostics.pmremReasons, { first: 1, manual: 1, sunMove: 1, weather: 1 });
  assert.ok(ibl.length && ibl.every(draw => draw.overview === 0));
  assert.ok(ibl.some(draw => draw.shared === 0.25), 'the IBL draw zeroes only the private sky weight, never the shared one');
  rig.setOverviewWeight(NaN);
  at(12, {}, false);
  assert.equal(u.uOverview.value, 0);
  assert.equal(uniforms.uOverviewWeight.value, 0);
});

test('one lit overview matte per frame, shared by the sky and the map, from OVERVIEW_MATTE and under the bloom threshold', () => {
  const { rig, u, at, uniforms } = makeRig();
  assert.equal(u.uOverviewMatte, uniforms.uOverviewMatte, 'the sky binds the shared uniform object');
  const fill = new THREE.Color(0, 0, 0), key = new THREE.Color(1, 0.9, 0.8), sky = new THREE.Color(0.6, 0.7, 0.9);
  const out = lightMatte(new THREE.Color(), key, Math.PI, sky, 0, fill);
  assert.ok(Math.abs(out.r - OVERVIEW_MATTE.r) < 1e-12 && Math.abs(out.b - OVERVIEW_MATTE.b * 0.8) < 1e-12, 'albedo × key / π');
  const levels: number[] = [];
  for (const [name, hour, weather] of HOURS) for (const perspective of [false, true]) {
    at(hour, weather, perspective);
    const m = uniforms.uOverviewMatte.value, k = uniforms.uKeyDir.value.y;
    const expected = lightMatte(new THREE.Color(), rig.key.color, rig.key.intensity * Math.max(0, k), rig.hemi.color, rig.hemi.intensity, uniforms.uFill.value);
    assert.ok(m.equals(expected), `${name}: lit from this frame's key, sky light and fill`);
    assert.ok(Math.max(m.r, m.g, m.b) < 0.25 * BLOOM_THRESHOLD, `${name}: ${m.getHexString()} far under the threshold`);
    levels.push(luma(m));
  }
  assert.ok(levels[6] > 2 * levels[12], 'the noon map border is brighter than the night one');
  // A lightning flash adds up to 2.5 to the sky light (sky.ts): the noon matte with it is still under the threshold.
  at(12.6, {}, false);
  const flash = lightMatte(new THREE.Color(), rig.key.color, rig.key.intensity, rig.hemi.color, rig.hemi.intensity + 2.5, uniforms.uFill.value);
  assert.ok(Math.max(flash.r, flash.g, flash.b) < 0.25 * BLOOM_THRESHOLD);
});

test('the solar height reaches uSunY every frame whichever light is the key, so a high moon is never day', () => {
  const { rig, at, uniforms, env } = makeRig();
  at(13, { cloud: 0 }, false);
  assert.equal(rig.keySource, 'sun');
  assert.equal(uniforms.uSunY.value, env.sunDir.y);
  assert.ok(uniforms.uSunY.value > 0.3);
  for (const moonPhase of [0.5, 0]) {
    at(22, { moonPhase, cloud: 0 }, false);
    assert.equal(uniforms.uSunY.value, env.sunDir.y, `moon phase ${moonPhase}`);
    assert.ok(uniforms.uSunY.value < 0.05, 'below the dayMix gate (smoothstep 0.05 → 0.3)');
  }
});

test('rigid depth accepts at most half a texel including the upstream corners and depth', () => {
  const sc = new THREE.OrthographicCamera(-10, 10, 10, -10, 1, 201);
  const basis = new THREE.Matrix4();
  const valid = (m: THREE.Matrix4) => compatibleShadowProjection(m, basis, sc, 1024);
  assert.ok(valid(new THREE.Matrix4().makeTranslation(0.5 / 1024, 0, 0)));
  assert.ok(!valid(new THREE.Matrix4().makeTranslation(0.4 / 1024, 0.4 / 1024, 0)));
  assert.ok(!valid(new THREE.Matrix4().makeTranslation(0, 0, 0.051 / 1024)));
  assert.ok(!valid(new THREE.Matrix4().makeRotationY(0.0001)));
});

test('a failed PMREM draw restores the visible sky and leaves the refresh pending', t => {
  for (const perspective of [false, true]) {
    const { rig, u, at, scene } = makeRig();
    rig.setOverviewWeight(0.5);
    at(10, {}, perspective);
    const keys = ['showSunDisc', 'uSkyCeil', 'uDome', 'uOvercastColor', 'uOverview'];
    const previous = keys.map(k => u[k].value);
    const texture = scene.environment;
    rig.refreshEnv();
    const fail = t.mock.method(THREE.PMREMGenerator.prototype, 'fromScene', () => { throw new Error('PMREM failed'); });
    try { assert.throws(() => at(10, {}, perspective), /PMREM failed/); } finally { fail.mock.restore(); }
    keys.forEach((key, i) => assert.equal(u[key].value, previous[i], key));
    assert.equal(scene.environment, texture);
    assert.equal(rig.diagnostics.pmrem, 1);
    assert.equal(rig.diagnostics.pmremReasons.manual, 0);
    at(10, {}, perspective);
    assert.equal(rig.diagnostics.pmrem, 2);
    assert.equal(rig.diagnostics.pmremReasons.manual, 1);
  }
});

type Fault = 'reject' | 'throw' | 'missing read' | 'missing draw' | 'missed clear' | 'attachment' | 'incomplete' | 'prior' | 'loss';

function shadowFixture() {
  const { rig, uniforms, renderer, scene, frame } = makeRig();
  const key = rig.key, shadow = key.shadow;
  rig.setShadowSize(128);
  const map = new THREE.WebGLRenderTarget(128, 128, { depthTexture: new THREE.DepthTexture(128, 128, THREE.UnsignedIntType) });
  map.depthTexture!.compareFunction = THREE.LessEqualCompare;
  shadow.map = map;
  const wood = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 1);
  wood.userData.shadowOnly = true;
  wood.name = 'trunks-shadow-inner';
  const chimp = new THREE.InstancedMesh(wood.geometry, wood.material, 1);
  chimp.name = 'chimps-shadow';
  chimp.customDepthMaterial = new THREE.MeshDepthMaterial();
  const bones = new THREE.DataTexture();
  wood.castShadow = chimp.castShadow = true;
  scene.add(key, key.target, wood, chimp);
  key.position.set(1, 4, 1);
  scene.updateMatrixWorld();
  const draws: string[] = [];
  let target: THREE.RenderTarget | null = null;
  const state = { fault: null as Fault | null, error: 0, lost: false, clears: 0, armed: false, disposed: 0 };
  const priorRead = new THREE.WebGLRenderTarget();
  let read: THREE.RenderTarget = priorRead;
  const pass = {
    enabled: true, autoUpdate: false, needsUpdate: false, type: THREE.PCFShadowMap,
    render(_lights: THREE.Light[], _root: THREE.Scene, _camera: THREE.Camera) {
      assert.equal(pass.needsUpdate, true);
      if (!shadow.autoUpdate && !shadow.needsUpdate) return;
      shadow.updateMatrices(key);
      target = shadow.map;
      if (target !== map) target!.addEventListener('dispose', disposed);
      if (wood.castShadow || state.fault !== 'missed clear') renderer.clear();
      if (wood.castShadow && chimp.castShadow) state.armed = pass.needsUpdate && shadow.needsUpdate;
      draws.push(wood.castShadow ? (chimp.castShadow ? 'full' : 'rigid') : 'dynamic');
      target = null;
      pass.needsUpdate = shadow.needsUpdate = false;
    },
  };
  function disposed() { state.disposed++; }
  const gl = {
    READ_FRAMEBUFFER: 1, READ_FRAMEBUFFER_BINDING: 2, DRAW_FRAMEBUFFER_BINDING: 3,
    NO_ERROR: 0, FRAMEBUFFER_COMPLETE: 4,
    getParameter(binding: number) { return binding === this.READ_FRAMEBUFFER_BINDING ? read : target; },
    getFramebufferAttachmentParameter(binding: number) {
      if (state.fault === 'attachment') return null;
      return (binding === this.READ_FRAMEBUFFER ? read : target)?.depthTexture;
    },
    checkFramebufferStatus: () => state.fault === 'incomplete' ? 0 : 4,
    isContextLost: () => state.lost,
    getError() { const error = state.error; state.error = 0; return error; },
    bindFramebuffer(_binding: number, value: THREE.RenderTarget) { read = value; },
    blitFramebuffer() {
      if (state.fault === 'throw') throw new Error('rejected copy');
      if (state.fault === 'reject') state.error = 1282;
      if (state.fault === 'loss') state.lost = true;
      draws.push('restore');
    },
  };
  const canvas = new EventTarget();
  Object.assign(renderer, {
    domElement: canvas, clear() { if (target === map) state.clears++; },
    shadowMap: pass, getContext: () => gl, getRenderTarget: () => target,
    setRenderTarget(t: THREE.RenderTarget | null) { target = t; },
    properties: { get(rt: unknown) {
      const missing = state.fault === 'missing read' && rt !== map || state.fault === 'missing draw' && rt === map;
      return { __webglFramebuffer: missing ? undefined : rt, __webglTexture: rt, uniforms: { uBones: { value: bones } } };
    } },
  });
  const original = pass.render, clear = renderer.clear;
  const tracker = rig.trackShadows(renderer, scene);
  const run = () => {
    draws.length = 0;
    pass.needsUpdate = shadow.needsUpdate = true;
    const light = key.matrixWorld, aim = key.target.matrixWorld, up = shadow.camera.up;
    pass.render([key], scene, frame.camera);
    assert.equal(pass.needsUpdate, state.lost);
    assert.equal(shadow.needsUpdate, state.lost);
    assert.equal(read, priorRead);
    assert.equal(key.matrixWorld, light);
    assert.equal(key.target.matrixWorld, aim);
    assert.equal(shadow.camera.up, up);
    const d = rig.diagnostics;
    assert.equal(d.requests, d.full + d.builds + d.hits + d.exact);
    assert.equal(renderer.clear, clear);
    assert.ok(wood.castShadow && chimp.castShadow && shadow.map === map);
    return draws;
  };
  return { rig, uniforms, key, map, wood, chimp, bones, run, tracker, pass, original, state, canvas, renderer, scene, frame };
}

test('PCF restores rigid depth before live draws, skips identical inputs and invalidates on swaps, motion and repacks', () => {
  const { rig, uniforms, key, map, wood, chimp, bones, run, tracker, pass, original } = shadowFixture();
  assert.deepEqual(run(), ['full']);
  assert.deepEqual(run(), ['full']);
  tracker.enabled = true;
  assert.deepEqual(run(), []);
  bones.needsUpdate = true;
  assert.deepEqual(run(), ['rigid', 'restore', 'dynamic']);
  const hash = rig.diagnostics.projectionHash;
  uniforms.uTime.value++;
  assert.deepEqual(run(), ['restore', 'dynamic']);
  assert.equal(rig.diagnostics.projectionHash, hash);
  assert.equal(rig.diagnostics.dynamicOnly, true);
  assert.deepEqual(run(), []);
  chimp.position.x++;
  chimp.updateMatrixWorld();
  assert.deepEqual(run(), ['restore', 'dynamic']);
  wood.instanceMatrix.needsUpdate = true;
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.rigidDirty, true);
  uniforms.uOrigin.value.x++;
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.reason, 'swap');
  rig.keySource = 'moon';
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.reason, 'keyFlip');
  key.position.x++;
  key.updateMatrixWorld();
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.reason, 'camMove');
  uniforms.uWind.value++;
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.bypasses, 1);
  tracker.dispose();
  assert.equal(pass.render, original);
  map.dispose();
});

for (const stage of ['build', 'hit']) {
  for (const fault of ['reject', 'throw', 'missing read', 'missing draw', 'missed clear', 'attachment', 'incomplete', 'prior'] as const) {
    test(`PCF ${stage} with ${fault} restores live state and redraws in the same submission`, t => {
      const { rig, uniforms, key, map, run, tracker, state } = shadowFixture();
      tracker.enabled = true;
      key.shadow.autoUpdate = false;
      run();
      if (stage === 'hit') {
        uniforms.uTime.value++;
        assert.deepEqual(run(), ['rigid', 'restore', 'dynamic']);
        // Exercise a cached basis that differs from the live one by less than half a texel.
        key.position.x += 0.00001;
        key.target.position.x += 0.00001;
        key.updateMatrixWorld();
        key.target.updateMatrixWorld();
      }
      const d = rig.diagnostics, before = { ...d }, clears = state.clears;
      state.fault = fault;
      if (fault === 'prior') {
        state.error = 1280;
        t.mock.method(console, 'warn', () => {});
      }
      uniforms.uTime.value++;
      const draws = run();
      assert.equal(draws.at(-1), 'full');
      assert.equal(draws.filter(draw => draw === 'full').length, 1);
      assert.equal(state.clears, clears + 1);
      assert.equal(state.armed, true);
      assert.equal(state.disposed, 1);
      assert.equal(d.dynamicOnly, false);
      assert.deepEqual([d.requests, d.full, d.failures, d.hits, d.builds, d.exact],
        [before.requests + 1, before.full + 1, 1, before.hits, before.builds, 0]);
      assert.equal(d.lastCopyGlError, fault === 'reject' ? 1282 : 0);
      assert.equal(d.lastPreexistingGlError, fault === 'prior' ? 1280 : 0);
      if (fault === 'prior') assert.ok(!draws.includes('restore'));
      const recovered = key.shadow.matrix.clone();
      state.fault = null;
      assert.deepEqual(run(), ['full'], 'identical repeat cannot reuse the failed layer');
      tracker.enabled = false;
      assert.deepEqual(run(), ['full']);
      assert.ok(key.shadow.matrix.equals(recovered), 'same projection as a forced reference draw');
      tracker.dispose();
      map.dispose();
    });
  }
}

test('idle context restoration drops both warmed targets without deleting stale handles', () => {
  const { rig, uniforms, key, map, wood, chimp, run, tracker, pass, original, state, canvas, renderer, scene, frame } = shadowFixture();
  const shadow = key.shadow, d = rig.diagnostics;
  tracker.enabled = true;
  shadow.autoUpdate = false;
  assert.deepEqual(run(), ['full']);
  uniforms.uTime.value++;
  assert.deepEqual(run(), ['rigid', 'restore', 'dynamic']);
  uniforms.uTime.value++;
  assert.deepEqual(run(), ['restore', 'dynamic']);
  map.addEventListener('dispose', () => state.disposed++);

  state.lost = true;
  canvas.dispatchEvent(new Event('webglcontextlost'));
  // Three replaces the pass before our restore listener runs. No draw while lost.
  const fresh = { ...pass, render(_lights: THREE.Light[], _root: THREE.Scene, _camera: THREE.Camera) {
    assert.ok(fresh.needsUpdate && shadow.needsUpdate && wood.castShadow && chimp.castShadow);
    assert.equal(shadow.map, null);
    shadow.map = map.clone();
    fresh.needsUpdate = shadow.needsUpdate = false;
  } };
  Object.assign(renderer, { shadowMap: fresh });
  state.lost = false;
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  assert.equal(pass.render, original);
  assert.equal(state.disposed, 0);
  assert.equal(shadow.map, null);
  assert.ok(fresh.needsUpdate && shadow.needsUpdate);
  fresh.render([key], scene, frame.camera);
  assert.ok(shadow.map && shadow.map !== map);
  assert.equal(d.reason, 'first');
  assert.deepEqual([d.requests, d.full, d.builds, d.hits, d.exact, d.failures], [4, 2, 1, 1, 0, 0]);
  assert.equal(state.disposed, 0);
  tracker.dispose();
});

test('context loss defers the redraw and forces a fresh map on restoration', () => {
  const { rig, uniforms, key, map, run, tracker, state, canvas, pass } = shadowFixture();
  tracker.enabled = true;
  run();
  state.fault = 'loss';
  uniforms.uTime.value++;
  assert.ok(!run().includes('full'));
  assert.equal(rig.diagnostics.failures, 1);
  assert.equal(rig.diagnostics.requests, 1);
  assert.equal(pass.needsUpdate, true);
  state.fault = null;
  state.lost = false;
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  assert.equal(key.shadow.map, null);
  key.shadow.map = map;
  assert.deepEqual(run(), ['full']);
  assert.equal(rig.diagnostics.reason, 'first');
  tracker.dispose();
  map.dispose();
});
