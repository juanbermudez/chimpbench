import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { BodyPercept, CallKind, Chimp } from '../src/types';
import {
  FILL_NEUTRAL, GESTATION_DAYS, GUT_FLANK, LID_FROM, LID_FULL, LID_MAX, MOOD_AGGRESSIVE, POST_CONFLICT_H, PREGNANT, STRESS_COAT, STRESS_FROM, TONIC_COAT,
  RIDER_COAT, arousalOf, bellyOf, bellyUnder, bodyChannels, coatUnder, coatValue, createChannels, flankOf, gutOf, lidOf, scratchOf, yawnOf,
} from '../src/render/creatures/bodystate';
import { BODY_STATE, createChimpMaterials, createSilhouetteMaterial } from '../src/render/creatures/material';
import { B, createMorph, ROW, ROW_TEXELS, PI, POSE_SIZE, createPose, blendPose, copyPose } from '../src/render/creatures/rig';
import { bodyStateOf, createWorld, tickWorld } from '../src/simulation';
import { worldHash } from './fixtures/golden';
import { buildChimpGeometry } from '../src/render/creatures/body';
import { createLock } from '../src/render/creatures/gait';
import { Posture } from '../src/render/creatures/intention';
import { createTransfer, packShadowSlots, proxyRow, writeGroundContacts, selectLod, advanceLod, shellBuffer, packShells, writeCover, clearCover, setChimpLight } from '../src/render/creatures';
import { installAtmosphere } from '../src/render/env/shared';
import { createInertia } from '../src/render/creatures/secondary';
import { Pw, vocalOverlay } from '../src/render/creatures/poses';

// Stage W8 (docs/staging/w8b-state-on-body.md): the state that drives decisions, read as channels the body can show
// (src/render/creatures/bodystate.ts). Every mapping is a stylization: the tests pin that each is monotonic and
// bounded, what the public stand-ins are, and that reading the state writes nothing. They do not say how a
// chimpanzee looks.

const grid = (n: number) => Array.from({ length: n + 1 }, (_, i) => i / n);
const rising = (xs: number[], f: (x: number) => number, what: string) => { let prev = -Infinity; for (const x of xs) { const y = f(x); assert.ok(Number.isFinite(y), `${what} at ${x}`); assert.ok(y >= prev - 1e-12, `${what} falls at ${x}: ${prev} then ${y}`); prev = y; } };

test('belly: never falls as the gut fills or a pregnancy advances; as built at the neutral fill; bounded', () => {
  rising(grid(200), f => bellyOf(f, 0), 'belly by fill');
  for (const fill of [0, 0.3, FILL_NEUTRAL, 1]) rising(grid(240).map(x => x * 260), d => bellyOf(fill, d), `belly by pregnancy days at fill ${fill}`);
  assert.equal(bellyOf(FILL_NEUTRAL, 0), 0, 'an ordinary animal is drawn as the mesh is built');
  assert.equal(bellyOf(0, 0), -1); assert.equal(bellyOf(1, 0), 1);
  assert.ok(Math.abs(bellyOf(FILL_NEUTRAL, GESTATION_DAYS) - PREGNANT) < 1e-9, 'a pregnancy at term adds PREGNANT');
  assert.equal(bellyOf(FILL_NEUTRAL, 0.2 * GESTATION_DAYS), 0, 'an early pregnancy does not show');
  for (const f of [-3, 0, 0.5, 1, 9]) for (const d of [-5, 0, 100, 227, 5000]) { const b = bellyOf(f, d); assert.ok(b >= -1 && b <= 1 + PREGNANT, `belly ${b} out of range`); }
  rising(grid(100), gutOf, 'the gut part');
});

test('flanks: from published reserves, else from poor health, and they follow the gut by GUT_FLANK; monotonic and bounded', () => {
  rising(grid(100).map(x => x * 3 - 1.5), r => flankOf(r, 1), 'flank by reserves');
  rising(grid(100), h => flankOf(undefined, h), 'flank by health');
  rising(grid(100), f => flankOf(0, 1, f), 'flank by gut fill');
  assert.equal(flankOf(undefined, 1), 0); assert.equal(flankOf(undefined, 0.95), 0, 'sound health: as built');
  assert.ok(flankOf(undefined, 0.6) < -0.5, 'poor health hollows the flanks');
  assert.equal(flankOf(-0.4, 1), -0.4, 'published reserves are used as they are');
  assert.ok(Math.abs(flankOf(0, 1, 0) + GUT_FLANK) < 1e-12 && Math.abs(flankOf(0, 1, 1) - GUT_FLANK) < 1e-12, 'an empty gut tucks them, a full one rounds them');
  for (const r of [undefined, -9, 0, 9]) for (const h of [0, 0.5, 1]) for (const f of [0, 0.7, 1]) { const v = flankOf(r, h, f); assert.ok(v >= -1 && v <= 1); }
});

test('eyelid and yawns: nothing below the threshold, then rising with felt sleepiness, bounded', () => {
  rising(grid(200), lidOf, 'lid'); rising(grid(200), yawnOf, 'yawn rate');
  assert.equal(lidOf(0), 0); assert.equal(lidOf(LID_FROM), 0, 'no droop by day');
  assert.ok(Math.abs(lidOf(LID_FULL) - LID_MAX) < 1e-12 && Math.abs(lidOf(1) - LID_MAX) < 1e-12, 'never more than LID_MAX while awake');
  assert.ok(LID_MAX < 0.7, 'an awake animal keeps its eye more than a third open');
  assert.equal(yawnOf(0), 1); assert.ok(yawnOf(1) > 5, 'a sleepy animal yawns several times as often');
});

test('arousal: rises with stress, with the fast and the slow state, takes a floor from the mood, stays in 0..1', () => {
  rising(grid(100), s => arousalOf(s, 'calm', undefined, undefined), 'arousal by stress');
  rising(grid(100), f => arousalOf(0, 'calm', 0.3, f), 'arousal by the fast state');
  rising(grid(100), s => arousalOf(0, 'calm', s, 0.4), 'arousal by the slow state');
  assert.equal(arousalOf(STRESS_FROM, 'calm', undefined, undefined), 0, 'ordinary stress raises nothing');
  assert.ok(Math.abs(arousalOf(1, 'calm', undefined, undefined) - STRESS_COAT) < 1e-12);
  assert.equal(arousalOf(0, 'aggressive', undefined, undefined), MOOD_AGGRESSIVE);
  assert.ok(Math.abs(arousalOf(0.9, 'calm', 1, 0) - TONIC_COAT) < 1e-12, 'with the states published, stress is not read and the slow state alone lifts the coat a little');
  assert.equal(arousalOf(0, 'calm', 1, 1), 1);
  for (const s of [-1, 0, 2]) for (const sl of [undefined, -1, 0.5, 3]) for (const f of [undefined, -1, 0.5, 3]) for (const m of ['calm', 'aggressive', 'excited', 'fearful'] as const) { const a = arousalOf(s, m, sl, f); assert.ok(a >= 0 && a <= 1); }
});

test('scratching: more with arousal, and raised for the ten minutes after a lost conflict and not after', () => {
  rising(grid(100), a => scratchOf(a, -1), 'scratch rate by arousal');
  assert.equal(scratchOf(0, -1), 1, 'the baseline');
  const after = scratchOf(0, 0), late = scratchOf(0, POST_CONFLICT_H - 1e-6), over = scratchOf(0, POST_CONFLICT_H + 1e-6);
  assert.ok(after > 3 && late === after, 'raised through the whole window (fraser2008: the entire ten minutes)');
  assert.equal(over, 1, 'and back at the baseline after it');
  assert.equal(POST_CONFLICT_H, 10 / 60);
});

test('the coat value: the clip\'s own value when calm, the larger of clip and arousal, pulled sleek by fear; within −1..1', () => {
  for (const b of grid(10)) assert.equal(coatValue(b, 0, 0), b, 'arousal and fear at 0: as before the stage');
  rising(grid(50), a => coatValue(0.2, a, 0), 'coat by arousal');
  rising(grid(50), b => coatValue(b, 0.3, 0.2), 'coat by the clip');
  let prev = Infinity; for (const f of grid(50)) { const v = coatValue(0.8, 0.5, f); assert.ok(v <= prev + 1e-12, 'fear only ever lowers it'); prev = v; }
  assert.equal(coatValue(1, 1, 1), -1, 'afraid: sleek whatever the clip holds');
  assert.equal(coatValue(1, 0, 0), 1, 'a display holds 1');
  for (const b of [-2, 0, 0.5, 3]) for (const a of [-2, 0, 0.5, 3]) for (const f of [-2, 0, 0.5, 3]) { const v = coatValue(b, a, f); assert.ok(v >= -1 && v <= 1); }
});

test('a carrier gives way to what it carries: no rounded belly under an infant on it, no tall coat under a rider', () => {
  // (Review: the infant is placed on the skeleton, so a full belly grew into the infant clinging to it.)
  for (const b of [-1, -0.4, 0]) { assert.equal(bellyUnder(b, true), b, 'a tucked belly stays as it is'); assert.equal(bellyUnder(b, false), b); }
  for (const b of [0.2, 0.93, 1 + PREGNANT]) { assert.equal(bellyUnder(b, true), 0, 'no rounder than built under an infant'); assert.equal(bellyUnder(b, false), b, 'and untouched without one'); }
  rising(grid(100).map(x => x * 3 - 1), b => bellyUnder(b, true), 'belly under an infant');
  for (const c of [-1, 0, 0.2, RIDER_COAT]) { assert.equal(coatUnder(c, true), c); assert.equal(coatUnder(c, false), c); }
  for (const c of [0.5, 1]) { assert.equal(coatUnder(c, true), RIDER_COAT); assert.equal(coatUnder(c, false), c); }
  assert.ok(RIDER_COAT > 0 && RIDER_COAT * BODY_STATE.COAT_RAISE <= 0.02, 'a rider sinks no more than two centimetres into the coat');
});

const animal = (o: Partial<Chimp> = {}): Chimp => ({ hunger: 0.3, energy: 1, stress: 0.05, health: 1, pregnancy: 0, mood: 'calm', action: 'rest', lastConflict: null, ...o } as Chimp);

test('one animal: the public stand-ins, and the Track E record in their place when the simulation gives one', () => {
  const ch = createChannels();
  // Public fields only (the default world): the belly from 1 − hunger, the lid from 1 − energy, the coat from stress and mood.
  bodyChannels(animal(), null, 10, ch);
  assert.ok(Math.abs(ch.belly) < 1e-9 && ch.flank === 0 && ch.lid === 0 && ch.arousal === 0 && ch.fear === 0 && ch.scratch === 1 && ch.yawn === 1, 'an ordinary animal: everything as built');
  assert.ok(bodyChannels(animal({ hunger: 0.05 }), null, 10, ch).belly > 0.8, 'fed');
  assert.ok(bodyChannels(animal({ hunger: 0.9 }), null, 10, ch).belly < -0.8 && ch.flank < -0.4, 'hungry: tucked');
  assert.ok(bodyChannels(animal({ energy: 0.1 }), null, 10, ch).lid > 0.4 && ch.yawn > 5, 'exhausted');
  assert.equal(bodyChannels(animal({ mood: 'fearful', action: 'flee' }), null, 10, ch).fear, 1);
  assert.equal(bodyChannels(animal({ mood: 'fearful', action: 'alarm' }), null, 10, ch).fear, 0, 'an alarm at a predator keeps its hair on end');
  // A lost conflict five minutes ago raises the scratch rate; a won one, or one an hour ago, does not.
  assert.ok(bodyChannels(animal({ lastConflict: { opponentId: 2, time: 10 - 5 / 60, won: false } }), null, 10, ch).scratch > 3);
  assert.equal(bodyChannels(animal({ lastConflict: { opponentId: 2, time: 10 - 5 / 60, won: true } }), null, 10, ch).scratch, 1);
  assert.equal(bodyChannels(animal({ lastConflict: { opponentId: 2, time: 9, won: false } }), null, 10, ch).scratch, 1);
  // The Track E record wins over the stand-ins, field by field.
  const body: BodyPercept = { gutFill: 0.1, reserves: -0.5, sleepiness: 0.9, arousal: 0.6, acute: 0.5 };
  bodyChannels(animal({ hunger: 0.05, energy: 1, stress: 0.9 }), body, 10, ch);
  assert.ok(ch.belly < -0.8, 'gut fill, not hunger');
  assert.ok(ch.flank < -0.9, 'reserves and the empty gut');
  assert.ok(ch.lid > 0.5 * LID_MAX, 'felt sleepiness, not energy');
  assert.ok(Math.abs(ch.arousal - 0.5 * 1.3) < 1e-9, 'the fast state amplified by the slow one, not stress');
});

test('the reader: null on the default parameters, the Track E record when its mechanisms run, and it writes nothing', () => {
  const plain = createWorld(48);
  for (let i = 0; i < 40; i++) tickWorld(plain);
  assert.equal(bodyStateOf(plain, plain.chimps[0]), null, 'no Track E mechanism: the public fields are all there is');
  const w = createWorld(48, { params: { energyLedger: 1, rhythmSleep: 1, endoStates: 1 } });
  for (let i = 0; i < 40; i++) tickWorld(w);
  const before = worldHash(w), json = JSON.stringify(w);
  let seen = 0;
  for (const c of w.chimps) {
    const b = bodyStateOf(w, c);
    if (!c.alive) { assert.equal(b, null); continue; }
    assert.ok(b, 'a living animal has a record');
    for (const v of Object.values(b)) assert.ok(typeof v === 'boolean' || Number.isFinite(v));
    if (b.gutFill !== undefined) { assert.ok(b.gutFill >= 0 && b.gutFill <= 1); seen++; }
    if (b.sleepiness !== undefined) assert.ok(b.sleepiness >= 0 && b.sleepiness <= 1);
  }
  assert.ok(seen > 10, 'gut fill is given once the ledger has run');
  assert.equal(worldHash(w), before, 'reading it changes no hash');
  assert.equal(JSON.stringify(w), json, 'and writes nothing to the World');
});

const patched = (mat: THREE.Material, lib: { vertexShader: string; fragmentShader: string }) => {
  const shader = { uniforms: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  (mat.onBeforeCompile as unknown as (s: typeof shader, r: null) => void)(shader, null);
  return shader;
};

test('daylight trims the camera fill, night retains a floor, and grazing scatter is bounded on both fur passes', () => {
  const mats = createChimpMaterials(1), u = mats.uniforms;
  for (const day of grid(10)) for (const close of grid(4)) {
    setChimpLight(u, day, close, 0);
    const prevRim = (0.02 + 0.05 * day) * (0.6 + 0.4 * close);
    assert.ok(Math.abs(u.uRim.value.r - 0.95 * prevRim * 0.5) < 1e-8);
    const floor = 0.175 * (0.65 + 0.35 * close);
    assert.ok(u.uFill.value.r >= floor);
    if (day === 1) assert.ok(u.uFill.value.r < 0.675 * (0.65 + 0.35 * close));
    assert.ok(u.uExposure.value >= 1.075 && u.uExposure.value < 1.15);
    const dry = u.uFill.value.r;
    setChimpLight(u, day, close, 0.8);
    assert.ok(u.uFill.value.r >= floor && u.uFill.value.r <= dry);
    if (day === 1) assert.equal(u.uFill.value.r, floor);
  }
  setChimpLight(u, 1, 1, 0, 0.12);
  const lowSun = u.uFill.value.r;
  assert.equal(u.uSkyBounce.value, 0);
  setChimpLight(u, 1, 1, 0, 0.8);
  assert.ok(u.uSkyBounce.value > 0 && u.uFill.value.r > lowSun);
  setChimpLight(u, 0, 1, 0, 0.8);
  assert.equal(u.uSkyBounce.value, 0);
  installAtmosphere();
  const fog = THREE.ShaderChunk.fog_fragment;
  assert.match(fog, /#ifdef MGOGO_CREATURE[^#]*fogGround \*= 0\.3/);
  assert.match(fog, /#ifdef MGOGO_CREATURE[^#]*fogFactor = min\( fogFactor, 0\.5 \)/);
  for (const mat of [mats.material, mats.shell]) {
    assert.equal(mat.defines?.MGOGO_CREATURE, '');
    const fs = patched(mat, THREE.ShaderLib.standard).fragmentShader;
    assert.ok(fs.includes('#include <fog_fragment>'));
    assert.match(fs, /gKey = directLight\.color/);
    assert.match(fs, /edge \+= gKey \* tips/);
    assert.match(fs, /s1 \* mix\(.*\+ s2 \* gHairTint/);
    assert.match(fs, /opening \* reflectedLight\.indirectDiffuse/);
    assert.doesNotMatch(fs, /outgoingLight \+= uRim/);
    // A local bound on the shader's added edge light. The two-pixel band
    // and background annulus are measured separately in the forest harness.
    const cap = fs.match(/min\(edge, ([\d.]+) \* outgoingLight\) \* grazing/);
    assert.ok(cap);
    assert.ok(1 + Number(cap[1]) <= 2 && Number(cap[1]) > 0);
  }
});

test('the shader: the coat, belly, flanks and breath are in the vertex code every pass shares, and no texel was added', () => {
  assert.equal(POSE_SIZE, PI.upperTeethCover + 1);
  assert.equal(ROW_TEXELS, ROW.ENV0 + 7, 'the row is as long as its layout says (rig.ts ROW)');
  assert.ok(ROW.P6 < ROW.F0, 'the body-state parameter texel lies inside the parameter block');
  assert.ok(BODY_STATE.COAT_RAISE >= 0.03 && BODY_STATE.COAT_RAISE <= 0.08, 'several centimetres (it was 0.006 to 0.024)');
  const mats = createChimpMaterials(1);
  const xray = createSilhouetteMaterial(mats.texture, false, { uOpacity: { value: 1 }, uViewport: { value: new THREE.Vector2() }, uBias: { value: 0 }, uLine: { value: new THREE.Color() }, uFillK: { value: 1 } });
  const terms = [`texelFetch(uBones, ivec2(${ROW.P6}, cSlot), 0)`, 'float cCoatM = cFurM * max(', `* ${BODY_STATE.COAT_RAISE.toFixed(5)};`, 'float cBody = cBellyM * (', 'normal * (cCoat + cBody + '];
  for (const [name, vs] of [['body', patched(mats.material, THREE.ShaderLib.standard).vertexShader], ['shell', patched(mats.shell, THREE.ShaderLib.standard).vertexShader],
    ['shadow', patched(mats.depth, THREE.ShaderLib.depth).vertexShader], ['x-ray', patched(xray, THREE.ShaderLib.basic).vertexShader]] as const)
    for (const term of terms) assert.ok(vs.includes(term), `${name} pass: vertex code lacks ${term}`);
  // The coat takes nothing on bare skin (the fur mask) and the lid is read from the free float of P5.
  const fs = patched(mats.material, THREE.ShaderLib.standard).fragmentShader;
  for (const marker of ['float cLid = vP5.z > 0.004', 'float cUp = clamp(vCoat, 0.0, 1.0), cSleek = clamp(-vCoat, 0.0, 1.0);']) assert.ok(fs.includes(marker), `fragment patch missing: ${marker}`);
});

test('grooming uses the supporting hand and active fingertip to bend the coat and compress shell tips', () => {
  const mats = createChimpMaterials(2);
  for (const mat of [mats.material, mats.shell]) {
    const vs = patched(mat, THREE.ShaderLib.standard).vertexShader;
    assert.match(vs, /int groomer = int\(cP6.w\) - 1/);
    assert.equal(vs.match(/cBone\(groomer,/g)?.length, 2);
    assert.ok(vs.includes(`cBone(groomer, ${B.fingR2.toFixed(5)})`));
    assert.ok(vs.includes(`texelFetch(uBones, ivec2(${ROW.P7}, cSlot), 0)`));
    assert.ok(vs.includes('cT += sweep *'));
    assert.ok(vs.includes('vCoat = mix(vCoat, -0.65, tipCompression)'));
    assert.ok(vs.includes('aShell * (1.0 - 0.65 * tipCompression)'));
  }
});

test('shadow slots retain offscreen casters in the light slice without uploading unchanged membership', () => {
  const cam = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 20);
  const bounds = new THREE.Frustum().setFromProjectionMatrix(cam.projectionMatrix);
  const slots = new THREE.InstancedBufferAttribute(new Float32Array(4), 1), sphere = new THREE.Sphere();
  const morph = createMorph(); morph.size = 1;
  const list = [0, 5.5, 90, 1].map((bx, slot) => ({ bx, by: 0, bz: -8, slot, morph, visible: slot !== 1, px: 1, fade: slot === 3 ? 0.9 : 0 }));
  const pack = () => packShadowSlots(list, slots, bounds, sphere);
  assert.equal(pack(), 2);
  assert.deepEqual([...slots.array.slice(0, 2)], [0, 1]);
  const version = slots.version;
  assert.equal(pack(), 2);
  assert.equal(slots.version, version);
  list[0].bz = -40;
  assert.equal(pack(), 1);
  assert.equal(slots.getX(0), 1);
  assert.ok(slots.version > version);
});

test('ground stamps use final planted joints and seat height, respect caller capacity and ignore lifted contacts', () => {
  const row = proxyRow(); row.id = 7; row.size = 1;
  row.points.set([3, 0.13, 2]);
  row.points.set([1, 0.13, 2, 2, 0.13, 2, 3, 0.08, 2, 4, 0.08, 2], 12);
  const a: Parameters<typeof writeGroundContacts>[0][number] = {
    id: 7, slot: 0, visible: true, fade: 0, elevated: 0, carry: 0, posture: Posture.quad,
    out: createPose(), planted: true, locks: [createLock(), createLock(), createLock(), createLock()], transfer: createTransfer(),
  };
  for (const lock of a.locks) lock.state = 1;
  a.out.v[PI.ground] = 1; a.out.v.fill(1, PI.contact, PI.contact + 4);
  const buf = new Float32Array(19).fill(-1);
  const read = (max = 10) => writeGroundContacts([a], [row], { groundHeight: () => 0 }, buf, max);
  assert.equal(read(2), 2);
  assert.equal(buf[8], -1);
  assert.equal(read(), 4);
  assert.deepEqual([...buf.slice(0, 4)], [1, 2, Math.fround(0.078), 1]);
  assert.equal(buf[16], -1);
  a.locks[0].state = 0; a.transfer.mask = 2; row.points[19] += 0.3; a.out.v[PI.contact + 3] = 0;
  assert.equal(read(), 0);
  a.posture = Posture.seated; a.planted = false;
  assert.equal(read(), 1);
  assert.deepEqual([...buf.slice(0, 4)], [3, 2, Math.fround(0.19), 1]);
  a.carry = 1;
  assert.equal(read(), 0);
  a.carry = 0; a.elevated = 2;
  assert.equal(read(), 0);
});

test('furred crown tangents stay continuous across the forehead on mid, fine and hero meshes', () => {
  const up = new THREE.Vector3(0, 1, 0);
  function tangent(n: THREE.Vector3, y: number) {
    const cap = new THREE.Vector3(0, 0, -1).addScaledVector(n.clone().add(up), n.z / (1 + n.y));
    const w = THREE.MathUtils.smoothstep(y, 1.105, 1.17);
    const down = n.clone().multiplyScalar(n.y).sub(up).normalize();
    if (n.y <= -0.5 || y <= 1.105) return down;
    if (w === 1 || !down.lengthSq()) return cap;
    return down.applyAxisAngle(n, w * Math.atan2(down.clone().cross(cap).dot(n), down.dot(cap)));
  }
  for (const tilt of [-0.01, 0, 0.01]) {
    const n = new THREE.Vector3(tilt, 1, -tilt).normalize(), t = tangent(n, 1.2);
    assert.ok(Math.abs(t.dot(n)) < 1e-5 && Math.abs(t.length() - 1) < 1e-5 && t.z < -0.99);
  }
  for (const h of [0.019, 0.0125, 0.009]) {
    const { geometry } = buildChimpGeometry(h, h === 0.019);
    const { position, normal, aRegA } = geometry.attributes;
    let max = 0, samples = 0;
    for (let i = 0; i < position.count; i++) {
      const y = position.getY(i);
      if (aRegA.getX(i) >= 0.5 || y < 1.105 || Math.abs(position.getX(i)) > h) continue;
      const n = new THREE.Vector3(1e-7, normal.getY(i), normal.getZ(i)).normalize();
      const right = tangent(n, y);
      n.x *= -1;
      max = Math.max(max, THREE.MathUtils.radToDeg(right.angleTo(tangent(n, y))));
      samples++;
    }
    const index = geometry.getIndex()!;
    let crossings = 0;
    for (let i = 0; i < index.count; i++) {
      const a = index.getX(i), b = index.getX(i % 3 === 2 ? i - 2 : i + 1);
      const x = position.getX(a), dx = position.getX(b) - x;
      if (dx <= 0 || x > 0 || x + dx < 0) continue;
      const u = -x / dx;
      if (THREE.MathUtils.lerp(aRegA.getX(a), aRegA.getX(b), u) >= 0.5) continue;
      const n0 = new THREE.Vector3().fromBufferAttribute(normal, a);
      const n1 = new THREE.Vector3().fromBufferAttribute(normal, b);
      const at = (t: number) => tangent(n0.clone().lerp(n1, t).normalize(),
        THREE.MathUtils.lerp(position.getY(a), position.getY(b), t));
      const jump = THREE.MathUtils.radToDeg(at(u - 1e-6).angleTo(at(u + 1e-6)));
      max = Math.max(max, jump);
      crossings++;
    }
    assert.ok(crossings > 0);
    assert.ok(samples > 0 && max < 5, h + ': ' + samples + ' vertices, ' + max + ' degrees');
    geometry.dispose();
  }
});

test('body and shell filter raw warped coordinates before physical derivatives and ordered discard', () => {
  const mats = createChimpMaterials(1);
  for (const mat of [mats.material, mats.shell]) {
    const shader = patched(mat, THREE.ShaderLib.standard);
    const fs = shader.fragmentShader;
    assert.match(shader.vertexShader, /float w = smoothstep\(1.105, 1.17, y\);/);
    for (const marker of ['max(w.x, max(w.y, w.z))', '3.0 * rawClump', '2.0 * rawClump', '1.0 - smoothstep(0.25, 1.0, fwidth(wph))', 'exposed * (1.0 - cover)', '0.24 * cover', '0.85 * crown']) assert.ok(fs.includes(marker));
    assert.ok(fs.indexOf('discard;') > fs.indexOf('#include <lights_physical_fragment>'));
    for (const [, lo, hi] of fs.matchAll(/smoothstep\(\s*([\d.]+),\s*([\d.]+),/g)) assert.ok(+lo < +hi);
    const matrix = fs.match(/int\[16\]\(([^)]+)\)/);
    assert.ok(matrix);
    const ranks = matrix[1].split(',').map(Number);
    for (let i = 0; i <= 16; i++) {
      const k = i / 16;
      assert.equal(ranks.filter(r => (r + 0.5) / 16 < k).length, i);
      assert.equal(ranks.filter(r => (r + 0.5) / 16 >= k).length, 16 - i);
    }
  }
});

function shellState(lod: number, px: number, lodFrom = lod): Parameters<typeof packShells>[0] {
  return { lod, lodFrom, lodT: 1, hadTips: false, drainTips: false, px, slot: 0, fade: 0, visible: true, carry: 0 };
}

test('D8 preserves RTS thresholds at every size, including worker fallback and hysteresis', () => {
  const fine = shellBuffer(), mid = shellBuffer();
  for (const ready of [4, 6, 5, 14, 15]) for (const previous of [2, 1, 0, 3]) {
    for (const px of [...Array.from({ length: 501 }, (_, i) => i), 55.01, 160.01, 249.99, 250.01, 285.01, 420.01]) {
      const lod = selectLod(px, previous, ready);
      const expected = (ready & 1) && (px > 160 || ((previous === 0 || previous === 3) && px >= 135))
        ? ((ready & 8) && (px > 420 || (previous === 3 && px >= 380)) ? 3 : 0)
        : (ready & 2) && (px > 55 || previous !== 2 && px >= 45) ? 1 : 2;
      assert.equal(lod, expected);
      const a = shellState(lod, px, previous);
      fine.count = mid.count = 0;
      packShells(a, fine, mid, 0, 'high', false);
      const rts = fine.count + mid.count;
      fine.count = mid.count = 0;
      packShells(a, fine, mid, 0, 'high', true);
      assert.ok(fine.count + mid.count >= rts);
      assert.equal(mid.count, lod === 1 && px > 250 ? 3 : 0);
      assert.equal(fine.count, lod === 0 || lod === 3 ? 3 : 0);
    }
  }
});

test('high close shell coverage follows every RTS Bayer step at both fine LOD switches', () => {
  function sweep(start: number, close: boolean) {
    const a = shellState(start, start === 0 ? 140 : 150);
    const fine = shellBuffer(), mid = shellBuffer();
    return Array.from({ length: 22 }, (_, frame) => {
      if (frame === 2) a.px = start === 0 ? 130 : 170;
      const k = advanceLod(a, selectLod(a.px, a.lod, 15), 1 / 60, true);
      fine.count = mid.count = 0;
      packShells(a, fine, mid, k, 'high', close);
      let cells = 0;
      for (const buffer of [fine, mid]) for (let i = 0; i < buffer.count; i++) {
        const fade = buffer.fades[i];
        for (let rank = 0; rank < 16; rank++) {
          const threshold = (rank + 0.5) / 16;
          if (fade > 0 ? threshold < fade : threshold >= -fade) cells++;
        }
      }
      return cells / 16;
    });
  }
  for (const start of [0, 1]) {
    const close = sweep(start, true);
    assert.deepEqual(close, sweep(start, false));
    assert.deepEqual([close[0], close.at(-1)], start === 0 ? [3, 0] : [0, 3]);
    const steps = close.slice(1).map((v, i) => Math.abs(v - close[i]));
    assert.equal(steps.filter(step => step === 3 / 16).length, 14);
    assert.equal(Math.max(...steps), 6 / 16);
  }
});

test('two full shell buffers retain complementary signs on reversal and drain on retreat', () => {
  const fine = shellBuffer(), mid = shellBuffer();
  const a = shellState(1, 260, 2);
  packShells(a, fine, mid, 0, 'high', true);
  assert.equal(mid.count, 3);
  mid.count = 0;
  a.px = 172;
  const k = advanceLod(a, 0, 0.125, true);
  for (let i = 0; i < 160; i++) { a.slot = i; packShells(a, fine, mid, k, 'high', true); }
  assert.notEqual(fine.slots.buffer, mid.slots.buffer);
  for (const b of [fine, mid]) { assert.equal(b.count, 480); assert.equal(b.slots[479], 159); }
  assert.equal(fine.fades[479], -0.5); assert.equal(mid.fades[479], 0.5);
  assert.equal(advanceLod(a, 1, 0, true), 0.5);
  fine.count = mid.count = 0;
  a.px = 260; packShells(a, fine, mid, advanceLod(a, 1, 1, true), 'high', true);
  a.px = 40; packShells(a, fine, mid, advanceLod(a, 2, 0.125, true), 'high', true);
  assert.equal(mid.fades[3], 0.5);
  fine.count = mid.count = 0;
  advanceLod(a, 0, 1, true);
  packShells(a, fine, mid, advanceLod(a, 3, 0.125, true), 'high', true);
  assert.equal(fine.count, 3); assert.equal(fine.fades[2], 0);
  fine.count = 0;
  packShells(a, fine, mid, 0, 'low', true);
  for (const override of [{ carry: 1 }, { visible: false }, { fade: 0.01 }] as const) packShells({ ...a, ...override }, fine, mid, 0, 'high', true);
  assert.equal(fine.count + mid.count, 0);
});

test('play cover survives copy and blend, releases on vocal overrides and reuses P5.w', () => {
  assert.equal(PI.upperTeethCover, POSE_SIZE - 1);
  const p = createPose(), q = createPose(), out = createPose(), w = new Pw().bind(p);
  w.face(0.5, 0, 0, 1); copyPose(q, p); w.reset(); blendPose(out, p, q, 0.5);
  const cover = ROW.P5 * 4 + 3, data = new Float32Array(ROW_TEXELS * 4).fill(-1);
  writeCover(data, 0, out);
  assert.deepEqual([...data.slice(cover - 1, cover + 2)], [-1, 0.5, -1]);
  const inert = createInertia(POSE_SIZE); inert.coef.fill(1);
  clearCover({ out, inert, outVel: new Float32Array(POSE_SIZE), prevOut: new Float32Array(POSE_SIZE) });
  writeCover(data, 0, out);
  assert.equal(data[cover], 0); assert.equal(inert.coef.at(-1), 0);
  const voices: (CallKind | null)[] = ['laugh', 'scream', 'alarm-hoo', null];
  for (const voice of voices) {
    w.face(0.5, 0, 0, 1);
    vocalOverlay(w, voice, Math.PI / 14, voice === 'laugh' ? 'playful' : 'fearful');
    assert.equal(w.get('upperTeethCover'), 0);
    if (voice === 'alarm-hoo') assert.ok(w.get('grin') === 0 && w.get('funnel') > 0.89);
    else assert.ok(w.get('grin') > 0.41);
  }
});
