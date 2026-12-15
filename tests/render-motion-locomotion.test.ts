// End-to-end Wave 2 C2-E biomechanics integration tests through createCreatures (gates GK-1..GK-20, Phase A/B kinetic contract).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import type { Chimp, Tree, Troop, World } from '../src/types';
import { branchFrame, createCreatures, readBranch, type Anim, type CreatureFrame, type CreatureLayer } from '../src/render/creatures';
import { createContactSurface, CS, CS_STRIDE } from '../src/render/creatures/contact';
import { RELEASE_TAU } from '../src/render/creatures/gait';
import { GC } from '../src/render/creatures/idle';
import { EVENT, BURST_KIND, LOAD_IDS, LOAD_VALUES, RECORD_FLOATS, massKg } from '../src/render/creatures/kinetic';
import { B, PARENT, PI, ROW, ROW_TEXELS, boneWorldAt } from '../src/render/creatures/rig';
import { createStage } from './helpers/creature-stage';
import { installDom, stubContainer } from './helpers/dom-stub';
import { bumpGround, flatGround, fordGround, logGround, slopeGround, type GroundFixture } from './helpers/ground-fixture';

type DebugLayer = CreatureLayer & { debug: { anim?: (id: number) => Anim | undefined; girdle?: boolean } };

function makeWorld(chimps: Chimp[], trees: Tree[] = []): World {
  const troops: Troop[] = [{ id: 0, name: 'Ngogo', color: '#f0a64a', emblem: 'C', center: [0, 0, 0], radius: 60, alphaId: -1, alphaSince: 0, maleHierarchy: [], femaleHierarchy: [], alphaHistory: [], adultMales: 0 }];
  return {
    seed: 7, time: 10, day: 1, hour: 10, tick: 0, size: 160,
    chimps, trees, troops, water: [], events: [], parties: [], interactions: [], calls: [], prey: [], stimuli: [],
    environment: { weather: 'clear', rain: 0, cloud: 0, wind: 0.2, humidity: 0.7, temperature: 22, lightningAt: -1, season: 'wet', dayOfYear: 100, daylight: 1, sunAltitude: 0.8, sunAzimuth: 2, moonPhase: 0.5, fruitIndex: 0.5 },
    rng: 1, nextId: 1000, births: 0, deaths: 0,
    stats: { births: 0, deaths: 0, conflicts: 0, injuries: 0, groomingBouts: 0, playBouts: 0, hunts: 0, huntSuccesses: 0, intergroupEncounters: 0, killings: 0, takeovers: 0, transfers: 0, reconciliations: 0 },
    ageRate: 1, modelPolicy: { mode: 'off', asyncGraceMinutes: 5 },
  };
}

function makeChimp(id: number, overrides: Partial<Chimp> = {}): Chimp {
  return {
    id, name: `C${id}`, troopId: 0, natalTroopId: 0, sex: 'male', age: 22, stage: 'adult',
    position: [0, 0, -5], heading: 0, action: 'travel', targetId: -1, actionTime: 600,
    hunger: 0.3, thirst: 0.3, energy: 0.8, social: 0.5, stress: 0.2, health: 1, rank: 0.5, elo: 1000, rankOrder: 1, motherId: -1, fatherId: -1,
    birthTime: 0, deathTime: null, causeOfDeath: null, skills: { climbing: 0.5, foraging: 0.5, hunting: 0.5, social: 0.5 }, bonds: {},
    personality: { boldness: 0.5, sociability: 0.5, aggression: 0.5, playfulness: 0.5 },
    appearance: { fur: 0.4, face: 0.4, build: 0.5, brow: 0.5, ears: 0.5 },
    memory: [], episodes: [], candidates: [], reason: '', decisionSource: 'rules', decisionVersion: 0, nextDecision: 0, controller: 'rules', awaitingDecisionSince: null,
    alive: true, pregnancy: 0, cooldown: 0, injury: 0, swelling: 0, cycleDay: -1, lactating: false, carryingMeat: 0,
    nest: null, mood: 'calm', vocal: null, vocalUntil: 0, partyId: 0, lastConflict: null, allies: [],
    ...overrides,
  };
}

test('contract-lock & C2-D earFlickStep hygiene: kinetic.ts uses env-contract and poses.ts drives discrete earFlickStep', () => {
  const kineticSrc = readFileSync(new URL('../src/render/creatures/kinetic.ts', import.meta.url), 'utf8');
  assert.ok(kineticSrc.includes("from '../env/env-contract'"), 'kinetic.ts imports KineticSnapshot/SupportLoads from env-contract');
  assert.ok(!kineticSrc.includes('env-bridge-stub'), 'kinetic.ts does not import env-bridge-stub');
  const posesSrc = readFileSync(new URL('../src/render/creatures/poses.ts', import.meta.url), 'utf8');
  assert.ok(posesSrc.includes('earFlickStep(e,'), 'poses.ts drives discrete earFlickStep instead of sine oscillators');
  const earFn = posesSrc.slice(posesSrc.indexOf('function earFlick('), posesSrc.indexOf('function quadStance('));
  assert.ok(!/\bsin\s*\(/.test(earFn), 'earFlick helper contains no sine oscillator');
  const creaturesSrc = readFileSync(new URL('../src/render/creatures.ts', import.meta.url), 'utf8');
  assert.ok(creaturesSrc.includes('createEarFlick('), 'creatures.ts allocates per-animal ear-flick state');
});

test('GK-1..GK-19 end-to-end on the 49-animal stage: locks, girdle, rotInert, gaze, breath, groom SDF, cling, climb', async () => {
  const stage = createStage();
  await stage.ready();
  let sawBank = false, sawRotInert = false, sawTrunkSolve = false, sawGroomSdf = false, sawCling = false;
  const breathSamples = new Set<number>();
  const rows = stage.rows(), END = ROW_TEXELS * 4;
  const walkerId = stage.roles.walk[0];
  const restId = stage.roles.rest[0];
  const groomerId = stage.roles.groom[0];
  const groomeeId = stage.roles.groomee[0];
  const infantId = stage.roles.infant[0];
  const climberId = stage.roles.climb[0];

  for (let f = 0; f < 180; f++) {
    stage.step(1 / 60);
    const w = stage.anim(walkerId);
    if (f === 0) {
      for (let l = 0; l < 4; l++) assert.equal(w.locks[l].tau, RELEASE_TAU, `lock ${l} uses RELEASE_TAU (${RELEASE_TAU})`);
    }
    if (Math.abs(w.bank) > 1e-3) sawBank = true;
    if (w.fk.solves[2] > 0) sawTrunkSolve = true;
    const r = stage.anim(restId);
    if ((r.rotInert.mask[0] | r.rotInert.mask[1]) !== 0 || (w.rotInert.mask[0] | w.rotInert.mask[1]) !== 0) sawRotInert = true;
    // Trigger a sharp clip transition on a stationary animal (rest -> display -> sleep) to exercise rotInert (>0.5 rad delta).
    if (f === 40) stage.layer.debug.clip = 'display';
    if (f === 80) stage.layer.debug.clip = 'sleep';
    if (f === 120) stage.layer.debug.clip = null;
    const gr = stage.anim(groomerId);
    if (gr.ap.groomValid && gr.ap.groomPartner === groomeeId && gr.ap.groomSiteN >= 0) {
      assert.ok(Math.abs(gr.ap.groomC0[GC.residual]) <= 0.02, `groom SDF residual ${gr.ap.groomC0[GC.residual]}`);
      sawGroomSdf = true;
    }
    const inf = stage.anim(infantId);
    if (inf.carry !== 0 && inf.carryBlend > 0.5) sawCling = true;
    const p6z = rows[w.slot * END + ROW.P6 * 4 + 2];
    breathSamples.add(Math.round(p6z * 1e4));
  }

  // Verify gaze P11 & pupils P12.xy on active walker.
  const w = stage.anim(walkerId);
  const p11 = rows.subarray(w.slot * END + ROW.P11 * 4, w.slot * END + ROW.P12 * 4);
  const p12 = rows.subarray(w.slot * END + ROW.P12 * 4, w.slot * END + ROW.P13 * 4);
  assert.ok(p11.every(Number.isFinite), 'P11 gaze angles finite');
  assert.ok(p12[0] >= 0.25 && p12[0] <= 0.60 && p12[1] >= 0.25 && p12[1] <= 0.60, `P12.xy pupils in [0.25, 0.60]: ${p12[0]}, ${p12[1]}`);
  assert.ok(breathSamples.size > 10, `P6.z breath oscillated across ${breathSamples.size} distinct values`);
  assert.ok(sawBank, 'turning walker produced non-zero turn bank (GK-10)');
  assert.ok(sawTrunkSolve, 'grounded walker ran pre-FK trunk solve for two-girdle drop (GK-18)');
  assert.ok(sawRotInert, 'clip transition activated rotation-vector inertialization (GK-11)');
  assert.ok(sawGroomSdf, 'grooming pair resolved SDF surface contact on partner (groom SDF)');
  assert.ok(sawCling, 'carried infant ran cling fur-hand coupling (GK-12)');
  assert.ok(stage.anim(climberId).fk.solves[1] > 10, 'climber ran bark limb solves (GK-13)');

  // A/B girdle toggle moves shoulder joint on walking chimp (GK-1 / GK-2).
  const sOn = createStage(), sOff = createStage();
  await Promise.all([sOn.ready(), sOff.ready()]);
  sOff.layer.debug.girdle = false;
  let maxShoulderDelta = 0;
  for (let f = 0; f < 90; f++) {
    sOn.step(1 / 60); sOff.step(1 / 60);
    const a = sOn.anim(walkerId).fk.p, b = sOff.anim(walkerId).fk.p;
    for (const bone of [B.uarmL, B.uarmR]) {
      const o = bone * 3;
      const d = Math.hypot(a[o] - b[o], a[o + 1] - b[o + 1], a[o + 2] - b[o + 2]);
      if (d > maxShoulderDelta) maxShoulderDelta = d;
    }
  }
  assert.ok(maxShoulderDelta > 0.005, `girdle toggle shifted shoulder by ${(maxShoulderDelta * 1000).toFixed(1)} mm`);
  sOn.dispose(); sOff.dispose();
  stage.dispose();
});

test('GK-3..GK-5 & contactSurfaceAt: walker on a 12-degree contactSurface slope actually walks, pitches uphill and locks stance limbs', () => {
  installDom();
  const ground = slopeGround(12);
  const c = makeChimp(1, { position: [0, 0, -8], heading: 0, action: 'travel' });
  const world = makeWorld([c]);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(4, 2, -6); camera.lookAt(0, -1, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  let contactCalls = 0;
  const tmpSurf = createContactSurface();
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: (x, z) => { ground.contactSurface(x, z, tmpSurf); return tmpSurf.y; },
    contactSurface: (x, z, out) => { contactCalls++; return ground.contactSurface(x, z, out); },
    treeAnchor: () => false, trunkAt: () => false,
  }) as DebugLayer;
  const frame: CreatureFrame = {
    dt: 1 / 60, elapsed: 0, selectedId: 1, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  let plantedFrames = 0, lockedLimbs = 0, walkingFrames = 0;
  for (let f = 0; f < 180; f++) {
    // 1 tick = 15 eco s = 15/3600 h; at 60x simRate one tick arrives every 15 real frames (0.25 s) -> 0.25 m/tick = 1.0 m/s real walk.
    if (f % 15 === 0) {
      world.tick++;
      world.time += 15 / 3600;
      c.position[2] += 0.25;
      c.heading = 0;
    }
    frame.elapsed = (f + 1) / 60;
    layer.update(frame);
    const a = layer.debug.anim!(1)!;
    if (a.moving && a.clip === 'walk') walkingFrames++;
    if (a.planted) plantedFrames++;
    for (let l = 0; l < 4; l++) if (a.locks[l].state === 1) lockedLimbs++;
  }
  const a = layer.debug.anim!(1)!;
  assert.ok(contactCalls > 100, `ctx.contactSurface queried ${contactCalls} times`);
  assert.ok(walkingFrames > 60, `chimp actually walked for ${walkingFrames} frames`);
  assert.ok(plantedFrames > 60, `walker planted for ${plantedFrames} frames`);
  assert.ok(lockedLimbs > 60, `stance locks engaged ${lockedLimbs} limb-frames`);
  assert.ok(a.planePitch < -0.1, `uphill walker pitched nose-up: planePitch=${a.planePitch.toFixed(3)} rad`);
  layer.dispose();
});

test('GK-14 & GK-20: WoodQueries.branchOffset sway, crown leap parabola + landing event, and Phase A/B kinetic parity', async () => {
  // 1. WoodQueries.branchOffset wired through readBranch.
  const f = branchFrame();
  const ok = readBranch({
    branchAnchor(_tree, _seed, top, axisRadius, center) {
      center?.set(2, 6, -4); top.set(2, 6.2, -4); axisRadius?.set(1, 0, 0, 0.12);
      return true;
    },
    limbInfo(_tree, _seed, out) {
      out.ax = 0; out.ay = 6; out.az = -4; out.radius = 0.12; out.bx = 4; out.by = 6; out.bz = -4;
      out.lobeRadius = 0.2; out.u = 0.65; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3;
      return true;
    },
    branchOffset(_tree, _seed, out, u) {
      assert.ok(Math.abs((u ?? 0) - 0.65) < 1e-6, 'branchOffset receives limbInfo.u');
      out.set(0.15, -0.05, 0.08);
      return true;
    },
  }, f, 1, 7, 0, 0, 0, 0);
  assert.equal(ok, true);
  assert.ok(Math.abs(f.center.x - 2.15) < 1e-5 && Math.abs(f.center.y - 5.95) < 1e-5 && Math.abs(f.center.z - (-3.92)) < 1e-5, 'branchOffset shifted branch center');
  assert.ok(Math.abs(f.top.x - 2.15) < 1e-5 && Math.abs(f.top.y - 6.11) < 1e-5 && Math.abs(f.top.z - (-3.92)) < 1e-5, 'branchOffset shifted branch top');

  // 2. Crown gap > 1.2 m triggers leapPoint parabola + startLanding + EVENT.landed in kinetic snapshot.
  installDom();
  const tree: Tree = { id: 1, species: 'Ficus', common: 'fig', position: [0, 0, -6], height: 12, canopy: 5, fruit: 0.5, maxFruit: 1 };
  const c = makeChimp(1, { position: [1.5, 6, -6], action: 'rest', targetId: 1 });
  const world = makeWorld([c], [tree]);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(0, 6, 4); camera.lookAt(0, 6, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  let bx = 1.5;
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: () => 0,
    treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
    trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
    branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(bx, 6, -6); top.set(bx, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
  }) as DebugLayer;
  const frame: CreatureFrame = {
    dt: 1 / 60, elapsed: 0, selectedId: 1, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  let sawLeap = false, maxLeapY = -Infinity, sawLandEvent = false;
  for (let fIdx = 0; fIdx < 240; fIdx++) {
    if (fIdx === 15) bx = 3.5; // 2.0 m gap > 1.2 m threshold -> triggers parabola leap
    frame.elapsed = (fIdx + 1) / 60;
    layer.update(frame);
    const a = layer.debug.anim!(1)!;
    if (a.cr.leapActive) { sawLeap = true; if (a.by > maxLeapY) maxLeapY = a.by; }
    const snap = layer.kinetic.snapshot;
    for (let r = 0; r < snap.count; r++) if (snap.rows[r].id === 1 && (snap.rows[r].eventFlags & EVENT.landed)) sawLandEvent = true;
  }
  assert.ok(sawLeap, 'crown gap > 1.2 m triggered parabolic leap (GK-14)');
  assert.ok(maxLeapY > 6.35, `leap parabola arched above chord (max y=${maxLeapY.toFixed(3)})`);
  assert.ok(sawLandEvent, 'leap touchdown published EVENT.landed in KineticSnapshot');
  layer.dispose();

  // 3. Phase A collectSupports() with arboreal mother + carried infant folds rider mass onto mother, plus 49-animal Phase B parity.
  {
    const mother = makeChimp(10, { sex: 'female', age: 22, position: [1.5, 6, -6], action: 'rest', targetId: 1 });
    const infant = makeChimp(11, { sex: 'male', age: 0.4, stage: 'infant', position: [1.5, 6, -6], action: 'nurse', motherId: 10 });
    const w2 = makeWorld([mother, infant], [tree]);
    const s2 = new THREE.Scene();
    const l2 = createCreatures({
      scene: s2, world: w2, container: stubContainer(1440, 900),
      groundHeight: () => 0,
      treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
      trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
      branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
      limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
    }) as DebugLayer;
    const f2: CreatureFrame = { ...frame, selectedId: 10 };
    for (let i = 0; i < 30; i++) { f2.elapsed = (i + 1) / 60; l2.update(f2); }
    f2.elapsed += 1 / 60;
    const loads = l2.collectSupports(f2);
    l2.update(f2);
    assert.equal(loads.count, 1, 'carried infant emits no standalone load; only mother support row emitted');
    assert.equal(loads.ids[0], 10, 'load actorId is mother');
    assert.equal(loads.ids[1], 1, 'load treeId is 1');
    assert.equal(loads.ids[2], 3, 'load limbIndex is 3');
    const expectKg = massKg(l2.debug.anim!(10)!.morph) + massKg(l2.debug.anim!(11)!.morph);
    assert.ok(Math.abs(loads.values[1] - expectKg) < 1e-3, `mother load ${loads.values[1].toFixed(2)} kg includes folded infant mass (${expectKg.toFixed(2)} kg)`);
    assert.equal(l2.kinetic.snapshot.count, 2, 'Phase B published rows for both animals');
    l2.dispose();
  }
  const stage = createStage();
  await stage.ready();
  for (let i = 0; i < 15; i++) stage.step(1 / 60);
  stage.frame.dt = 1 / 60; stage.frame.elapsed += 1 / 60;
  const loads = stage.layer.collectSupports(stage.frame);
  stage.layer.update(stage.frame);
  const snap = stage.layer.kinetic.snapshot;
  assert.equal(snap.count, stage.ids.length, 'Phase B published rows for all 49 animals');
  assert.ok(snap.wakes.count > 0, `Phase B published ${snap.wakes.count} ground wakes`);
  for (let i = 0; i < loads.count; i++) {
    assert.ok(loads.ids[i * LOAD_IDS] > 0 && Number.isFinite(loads.values[i * LOAD_VALUES + 1]));
  }
  stage.dispose();
});

test('R1-1: Phase A collectSupports matches Phase B state (< 0.01 kg) across put-down, pickup, and bidirectional branch<->trunk transfers', () => {
  installDom();
  const tree: Tree = { id: 1, species: 'Ficus', common: 'fig', position: [0, 0, -6], height: 12, canopy: 5, fruit: 0.5, maxFruit: 1 };
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(0, 6, 4); camera.lookAt(0, 6, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const baseFrame = (): CreatureFrame => ({
    dt: 1 / 60, elapsed: 0, selectedId: 10, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  });

  // 1a. Arboreal mother + infant put-down (f=50) -> completed -> pickup (f=120): Phase A vs Phase B parity every frame.
  {
    const mother = makeChimp(10, { sex: 'female', age: 22, position: [1.5, 6, -6], action: 'rest', targetId: 1 });
    const infant = makeChimp(11, { sex: 'male', age: 1.2, stage: 'infant', position: [1.5, 6, -6], action: 'nurse', motherId: 10, targetId: 1 });
    const world = makeWorld([mother, infant], [tree]);
    const scene = new THREE.Scene();
    const layer = createCreatures({
      scene, world, container: stubContainer(1440, 900),
      groundHeight: () => 0,
      treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
      trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
      branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
      limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
    }) as DebugLayer;
    const f = baseFrame();
    let sawCarried = false, sawPutDown = false, sawPickedUp = false;
    for (let i = 0; i < 200; i++) {
      if (i % 15 === 0) { world.tick++; world.time += 15 / 3600; }
      if (i === 50) { infant.action = 'forage'; infant.position[0] = 2.4; }
      if (i === 120) { infant.action = 'nurse'; infant.position[0] = 1.5; }
      f.elapsed = (i + 1) / 60;
      const loads = layer.collectSupports(f);
      layer.update(f);
      const mA = layer.debug.anim!(10)!, iA = layer.debug.anim!(11)!;
      const mKg = massKg(mA.morph), iKg = massKg(iA.morph);
      let pubMotherKg = 0, pubInfantKg = 0;
      for (let r = 0; r < loads.count; r++) {
        const aid = loads.ids[r * LOAD_IDS], kg = loads.values[r * LOAD_VALUES + 1];
        if (aid === 10) pubMotherKg += kg;
        if (aid === 11) pubInfantKg += kg;
      }
      const carriedNow = iA.carry !== 0 && iA.carrierId === 10;
      const expectMother = mKg + (carriedNow ? iKg : 0);
      if (i > 5) {
        assert.ok(Math.abs(pubMotherKg - expectMother) < 0.01, `f=${i}: Phase A mother kg ${pubMotherKg.toFixed(3)} vs Phase B ${expectMother.toFixed(3)} (carry=${iA.carry})`);
        if (carriedNow) { assert.equal(pubInfantKg, 0, `f=${i}: carried infant has no standalone support row`); sawCarried = true; }
        else if (i > 80 && i < 120) { assert.ok(Math.abs(pubInfantKg - iKg) < 0.01, `f=${i}: put-down infant publishes own mass ${pubInfantKg.toFixed(3)} vs ${iKg.toFixed(3)}`); sawPutDown = true; }
        if (i > 150 && carriedNow) sawPickedUp = true;
      }
    }
    assert.ok(sawCarried && sawPutDown && sawPickedUp, `observed carried=${sawCarried}, putDown=${sawPutDown}, pickedUp=${sawPickedUp}`);
    layer.dispose();
  }

  // 1b. Extended 600-frame bidirectional branch <-> trunk transfer (60 Hz, 15x playback, climbs ticks 2..4, rests tick 5)
  // across unoffset, constant (0, -0.05, 0), and three-axis (0.15, -0.05, 0.08) branchOffset callbacks:
  // zero cumulative drift on frames 0..10, hosted seat consistency at frame 599 (seatHost === 20), exact limb IDs & weights
  // matching Phase B transfer state on every frame (including frame 304 and frames 426..429), 100% parity between paired
  // (Phase A+B) and update-only paths, and zero Phase A FK solves or branchOffset reads.
  {
    const offsetCases = [
      { label: 'unoffset', off: null as readonly [number, number, number] | null, expectY: 6.16 },
      { label: 'const(0,-0.05,0)', off: [0, -0.05, 0] as const, expectY: 6.11 },
      { label: '3axis(0.15,-0.05,0.08)', off: [0.15, -0.05, 0.08] as const, expectY: 6.11 },
    ];
    for (const oc of offsetCases) {
      const runActor20 = (paired: boolean) => {
        const c = makeChimp(20, { position: [1.5, 6, -6], action: 'rest', targetId: 1 });
        const world = makeWorld([c], [tree]);
        const scene = new THREE.Scene();
        let inPhaseA = false, phaseAOffsetCalls = 0;
        const layer = createCreatures({
          scene, world, container: stubContainer(1440, 900),
          groundHeight: () => 0,
          treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
          trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
          branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
          limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
          branchOffset: oc.off ? (_tree, _seed, out) => {
            if (inPhaseA) phaseAOffsetCalls++;
            out.set(oc.off![0], oc.off![1], oc.off![2]);
            return true;
          } : undefined,
        }) as DebugLayer;
        const f = baseFrame(); f.selectedId = 20; f.simRate = 15; f.playbackRate = 15;
        const states: string[] = [];
        const xs = new Float64Array(600), ys = new Float64Array(600), zs = new Float64Array(600), topYs = new Float64Array(600);
        const hosts = new Int32Array(600);
        let sawB2T = 0, sawT2B = 0, ecoClock = 0, ticks = 0, phaseAFk = 0;
        for (let i = 0; i < 600; i++) {
          ecoClock += (1 / 60) * 15;
          while (ecoClock >= 15 - 1e-9) {
            ecoClock = Math.max(0, ecoClock - 15); ticks++; world.tick = ticks; world.time += 15 / 3600;
            if (ticks >= 2 && ticks < 5) { c.action = 'climb'; c.position[0] = 0.2; c.position[1] = Math.max(1.5, 6 - (ticks - 1) * 1.1); }
            else if (ticks >= 5) { c.action = 'rest'; c.position[0] = 1.5; c.position[1] = 6; }
          }
          f.elapsed = (i + 1) / 60;
          f.subTick = ecoClock / 15;
          const loads = paired ? (() => {
            const pre = layer.debug.anim!(20);
            const s0 = pre ? pre.fk.solves[0] + pre.fk.solves[1] + pre.fk.solves[2] : 0;
            inPhaseA = true;
            const out = layer.collectSupports(f);
            inPhaseA = false;
            const mid = layer.debug.anim!(20);
            const s1 = mid ? mid.fk.solves[0] + mid.fk.solves[1] + mid.fk.solves[2] : 0;
            phaseAFk += s1 - s0;
            return out;
          })() : null;
          layer.update(f);
          const a = layer.debug.anim!(20)!;
          const tr = a.transfer;
          states.push(`${tr.phase}:${tr.support}:${tr.from}:${tr.to}:${tr.elapsed.toFixed(6)}`);
          xs[i] = a.bx; ys[i] = a.by; zs[i] = a.bz; topYs[i] = a.branch.top.y; hosts[i] = a.cr.seatHost;
          if (paired && loads) {
            const kg = massKg(a.morph);
            let wSum = 0, trunkW = 0, branchW = 0, trunkKg = 0, branchKg = 0, rows20 = 0;
            for (let r = 0; r < loads.count; r++) {
              if (loads.ids[r * LOAD_IDS] !== 20) continue;
              rows20++;
              const limb: number = loads.ids[r * LOAD_IDS + 2];
              const rKg = loads.values[r * LOAD_VALUES + 1], rW = loads.values[r * LOAD_VALUES + 3];
              assert.ok(limb === 0 || limb === 3, `${oc.label} f=${i}: unexpected limb ${limb}`);
              if (limb === 0) { trunkW += rW; trunkKg += rKg; } else { branchW += rW; branchKg += rKg; }
              wSum += rW;
            }
            if (tr.phase === 'idle') {
              if (tr.support === 'trunk') {
                assert.equal(rows20, 1, `${oc.label} f=${i}: idle trunk publishes 1 row`);
                assert.ok(Math.abs(trunkW - 1) < 1e-4 && branchW === 0, `${oc.label} f=${i}: idle trunk weight (${trunkW}, ${branchW})`);
                assert.ok(Math.abs(trunkKg - kg) < 0.01 && branchKg === 0, `${oc.label} f=${i}: idle trunk kg (${trunkKg} vs ${kg})`);
              } else if (tr.support === 'branch') {
                assert.equal(rows20, 1, `${oc.label} f=${i}: idle branch publishes 1 row`);
                assert.ok(Math.abs(branchW - 1) < 1e-4 && trunkW === 0, `${oc.label} f=${i}: idle branch weight (${trunkW}, ${branchW})`);
                assert.ok(Math.abs(branchKg - kg) < 0.01 && trunkKg === 0, `${oc.label} f=${i}: idle branch kg (${branchKg} vs ${kg})`);
              }
            } else {
              const uTr = tr.duration > 1e-4 ? Math.min(1, Math.max(0, tr.elapsed / tr.duration)) : 1;
              const wTo = uTr * uTr * (3 - 2 * uTr), wFrom = 1 - wTo;
              const expTrunkW = tr.from === 'trunk' ? wFrom : tr.to === 'trunk' ? wTo : 0;
              const expBranchW = tr.from === 'branch' ? wFrom : tr.to === 'branch' ? wTo : 0;
              assert.ok(Math.abs(wSum - 1) < 1e-4, `${oc.label} f=${i}: transfer weights sum to 1 (got ${wSum})`);
              assert.ok(Math.abs(trunkW - expTrunkW) < 1e-4 && Math.abs(branchW - expBranchW) < 1e-4,
                `${oc.label} f=${i}: split weights (${trunkW.toFixed(4)}, ${branchW.toFixed(4)}) vs expected (${expTrunkW.toFixed(4)}, ${expBranchW.toFixed(4)})`);
              assert.ok(Math.abs(trunkKg + branchKg - kg) < 0.01, `${oc.label} f=${i}: mass conserved (${(trunkKg + branchKg).toFixed(3)} vs ${kg.toFixed(3)})`);
              if (trunkW > 0 && branchW > 0) { if (tr.from === 'branch') sawB2T++; else sawT2B++; }
            }
          }
        }
        layer.dispose();
        return { states, xs, ys, zs, topYs, hosts, sawB2T, sawT2B, phaseAFk, phaseAOffsetCalls };
      };
      const paired = runActor20(true);
      const updOnly = runActor20(false);
      assert.equal(paired.phaseAFk, 0, `${oc.label}: Phase A ran ${paired.phaseAFk} FK solves (must be 0)`);
      assert.equal(paired.phaseAOffsetCalls, 0, `${oc.label}: Phase A called branchOffset ${paired.phaseAOffsetCalls} times (must be 0)`);
      assert.ok(paired.sawB2T >= 20, `${oc.label}: branch -> trunk split across ${paired.sawB2T} frames`);
      assert.ok(paired.sawT2B >= 20, `${oc.label}: trunk -> branch split across ${paired.sawT2B} frames`);
      // Stationary frames 0..10: zero cumulative drift on body Y and branch top Y.
      for (let i = 0; i <= 10; i++) {
        assert.ok(Math.abs(paired.ys[i] - oc.expectY) < 1e-6, `${oc.label} f=${i}: paired body Y ${paired.ys[i]} !== ${oc.expectY}`);
        assert.ok(Math.abs(updOnly.ys[i] - oc.expectY) < 1e-6, `${oc.label} f=${i}: update-only body Y ${updOnly.ys[i]} !== ${oc.expectY}`);
        assert.ok(Math.abs(paired.topYs[i] - oc.expectY) < 1e-6, `${oc.label} f=${i}: branch top Y ${paired.topYs[i]} !== ${oc.expectY}`);
      }
      // Hosted seat (frame 599, seatHost === 20): offset applied consistently on both paths.
      assert.equal(paired.hosts[599], 20, `${oc.label} f=599: actor 20 hosts its own lying bough`);
      assert.ok(Math.abs(paired.ys[599] - oc.expectY) < 1e-6, `${oc.label} f=599: paired hosted Y ${paired.ys[599]} !== ${oc.expectY}`);
      assert.ok(Math.abs(updOnly.ys[599] - oc.expectY) < 1e-6, `${oc.label} f=599: update-only hosted Y ${updOnly.ys[599]} !== ${oc.expectY}`);
      // Key transfer checkpoints (frame 304 idle branch; frames 426..427 idle trunk; frame 428..429 trunk -> branch reach).
      assert.equal(paired.states[304], 'idle:branch:branch:branch:0.000000', `${oc.label} f=304: idle on branch`);
      assert.equal(paired.states[426], 'idle:trunk:trunk:trunk:0.000000', `${oc.label} f=426: idle on trunk`);
      assert.equal(paired.states[427], 'idle:trunk:trunk:trunk:0.000000', `${oc.label} f=427: idle on trunk`);
      assert.ok(paired.states[428].startsWith('reach:branch:trunk:branch:'), `${oc.label} f=428: enters trunk->branch reach`);
      assert.ok(paired.states[429].startsWith('reach:branch:trunk:branch:'), `${oc.label} f=429: stays in trunk->branch reach`);
      // Exact 600-frame parity between paired Phase A+B and update-only across transfer state and rendered body position.
      for (let i = 0; i < 600; i++) {
        assert.equal(paired.states[i], updOnly.states[i], `${oc.label} f=${i}: paired vs update-only transfer parity`);
        assert.ok(Math.abs(paired.xs[i] - updOnly.xs[i]) < 1e-9 && Math.abs(paired.ys[i] - updOnly.ys[i]) < 1e-9 && Math.abs(paired.zs[i] - updOnly.zs[i]) < 1e-9,
          `${oc.label} f=${i}: paired vs update-only body XYZ parity`);
      }
    }
  }
});

test('R4-1: startPutDown subtracts exact applied carrier displacement during trunk-to-branch blend and hosted-carrier seating', () => {
  installDom();
  const tree: Tree = { id: 1, species: 'Ficus', common: 'fig', position: [0, 0, -6], height: 12, canopy: 5, fruit: 0.5, maxFruit: 1 };
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(0, 6, 4); camera.lookAt(0, 6, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();

  // 4a. Weighted trunk-to-branch carrier put-down (female 20 + male infant 11, 60 Hz, 15x playback):
  // pulse (0, -0.05, 0) at frame 427 and continuous sinusoid through frame 427 -> 0 from 428 onward vs always-zero control.
  {
    type OffsetMode = 'zero' | 'pulse427' | 'sin427';
    const evalOffset = (mode: OffsetMode, fIdx: number, out: THREE.Vector3) => {
      if (mode === 'pulse427') {
        if (fIdx === 427) out.set(0, -0.05, 0);
        else out.set(0, 0, 0);
      } else if (mode === 'sin427') {
        if (fIdx >= 0 && fIdx <= 427) out.set(0.08 * Math.sin(0.2 * fIdx), -0.05 * Math.cos(0.15 * fIdx), 0.06 * Math.sin(0.31 * fIdx));
        else out.set(0, 0, 0);
      } else {
        out.set(0, 0, 0);
      }
    };
    const runWeighted = (mode: OffsetMode, paired: boolean) => {
      const mother = makeChimp(20, { sex: 'female', age: 22, position: [1.5, 6, -6], action: 'rest', targetId: 1 });
      const infant = makeChimp(11, { sex: 'male', age: 1.2, stage: 'infant', position: [2.4, 6, -6], action: 'forage', motherId: 20, targetId: 1 });
      const world = makeWorld([mother, infant], [tree]);
      const scene = new THREE.Scene();
      let curFrame = 0, inPhaseA = false, phaseAOffCalls = 0;
      const layer = createCreatures({
        scene, world, container: stubContainer(1440, 900),
        groundHeight: () => 0,
        treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
        trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
        branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
        limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
        branchOffset(_tree, _seed, out, _u, previous) {
          if (inPhaseA) phaseAOffCalls++;
          evalOffset(mode, previous ? curFrame - 1 : curFrame, out);
          return true;
        },
      }) as DebugLayer;
      const f: CreatureFrame = {
        dt: 1 / 60, elapsed: 0, selectedId: 20, simRate: 15, playbackRate: 15, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
        viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
      };
      const snaps = new Map<number, { sy: number; cy: number; bx: number; by: number; bz: number; carry: number; putDown: boolean }>();
      let ecoClock = 0, ticks = 0, motherTrunkK427 = 0;
      for (let i = 0; i <= 500; i++) {
        curFrame = i;
        ecoClock += (1 / 60) * 15;
        while (ecoClock >= 15 - 1e-9) {
          ecoClock = Math.max(0, ecoClock - 15); ticks++; world.tick = ticks; world.time += 15 / 3600;
          if (ticks >= 2 && ticks < 5) { mother.action = 'climb'; mother.position[0] = 0.2; mother.position[1] = Math.max(1.5, 6 - (ticks - 1) * 1.1); }
          else if (ticks >= 5) { mother.action = 'rest'; mother.position[0] = 1.5; mother.position[1] = 6; }
        }
        if (i === 59) { infant.action = 'nurse'; infant.position[0] = 1.5; }
        if (i === 428) { infant.action = 'forage'; infant.position[0] = 2.4; }
        f.elapsed = (i + 1) / 60;
        f.subTick = ecoClock / 15;
        if (paired) { inPhaseA = true; layer.collectSupports(f); inPhaseA = false; }
        layer.update(f);
        const mA = layer.debug.anim!(20)!, iA = layer.debug.anim!(11)!;
        if (i === 427) motherTrunkK427 = mA.trunkK;
        if (i === 427 || i === 428 || i === 440 || i === 452 || i === 490) {
          snaps.set(i, { sy: iA.cr.sy, cy: iA.cr.cy, bx: iA.bx, by: iA.by, bz: iA.bz, carry: iA.carry, putDown: iA.putDown });
        }
      }
      layer.dispose();
      return { snaps, motherTrunkK427, phaseAOffCalls };
    };
    for (const paired of [false, true]) {
      const tag = paired ? 'paired' : 'update-only';
      const base = runWeighted('zero', paired);
      assert.equal(base.phaseAOffCalls, 0, `${tag} zero: 0 Phase A branchOffset reads`);
      assert.ok(base.motherTrunkK427 > 0.2 && base.motherTrunkK427 < 0.8, `${tag}: mother blending off trunk at 427 (trunkK=${base.motherTrunkK427.toFixed(4)})`);
      assert.ok(base.snaps.get(427)!.carry !== 0, `${tag}: infant carried at 427`);
      assert.ok(base.snaps.get(428)!.putDown, `${tag}: put-down starts at 428`);
      assert.equal(base.snaps.get(452)!.carry, 0, `${tag}: infant independent at 452`);
      for (const mode of ['pulse427', 'sin427'] as const) {
        const cur = runWeighted(mode, paired);
        assert.equal(cur.phaseAOffCalls, 0, `${tag}/${mode}: 0 Phase A branchOffset reads`);
        const tol = mode === 'pulse427' ? 1e-9 : 1e-5; // pulse427 is exact 0 mm; sin427 retains only sub-0.01 mm carry-spring history from 369 frames of sway
        for (const frameIdx of [428, 440, 452, 490]) {
          const a = cur.snaps.get(frameIdx)!, b = base.snaps.get(frameIdx)!;
          assert.ok(Math.abs(a.sy - b.sy) < tol, `${tag}/${mode} f=${frameIdx}: cr.sy err ${((a.sy - b.sy) * 1000).toFixed(6)} mm`);
          assert.ok(Math.abs(a.cy - b.cy) < tol, `${tag}/${mode} f=${frameIdx}: cr.cy err ${((a.cy - b.cy) * 1000).toFixed(6)} mm`);
          if (frameIdx >= 440) {
            const dXyz = Math.hypot(a.bx - b.bx, a.by - b.by, a.bz - b.bz);
            assert.ok(dXyz < tol, `${tag}/${mode} f=${frameIdx}: rendered XYZ err ${(dXyz * 1000).toFixed(6)} mm`);
          }
        }
      }
    }
  }

  // 4b. Hosted-carrier put-down: carrier 31 rests beside host 30 on host 30's deflected bough (seed 30 deflects on frame 59,
  // seed 31 & 32 have 0 own offset), and infant 32 puts down at frame 60 -> 0 mm residual error vs zero control.
  {
    const runHosted = (pulse: boolean, paired: boolean) => {
      const host = makeChimp(30, { sex: 'male', age: 24, position: [1.5, 6, -6], action: 'rest', targetId: 1 });
      const mother = makeChimp(31, { sex: 'female', age: 22, position: [1.5, 6, -6], action: 'rest', targetId: 1 });
      const infant = makeChimp(32, { sex: 'male', age: 1.2, stage: 'infant', position: [2.4, 6, -6], action: 'forage', motherId: 31, targetId: 1 });
      const world = makeWorld([host, mother, infant], [tree]);
      const scene = new THREE.Scene();
      let curFrame = 0, inPhaseA = false, phaseAOffCalls = 0;
      const layer = createCreatures({
        scene, world, container: stubContainer(1440, 900),
        groundHeight: () => 0,
        treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
        trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
        branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
        limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
        branchOffset(_tree, seed, out, _u, previous) {
          if (inPhaseA) phaseAOffCalls++;
          const fAt = previous ? curFrame - 1 : curFrame;
          if (pulse && seed === 30 && fAt === 59) out.set(0.08, -0.05, 0.04);
          else out.set(0, 0, 0);
          return true;
        },
      }) as DebugLayer;
      const f: CreatureFrame = {
        dt: 1 / 60, elapsed: 0, selectedId: 31, simRate: 15, playbackRate: 15, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
        viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
      };
      const snaps = new Map<number, { sy: number; cy: number; bx: number; by: number; bz: number; carry: number; putDown: boolean }>();
      let motherHost59 = -1;
      for (let i = 0; i <= 110; i++) {
        curFrame = i;
        if (i % 60 === 0 && i > 0) { world.tick++; world.time += 15 / 3600; }
        if (i === 15) { infant.action = 'nurse'; infant.position[0] = 1.6; }
        if (i === 60) { infant.action = 'forage'; infant.position[0] = 2.4; }
        f.elapsed = (i + 1) / 60;
        if (paired) { inPhaseA = true; layer.collectSupports(f); inPhaseA = false; }
        layer.update(f);
        const mA = layer.debug.anim!(31)!, iA = layer.debug.anim!(32)!;
        if (i === 59) motherHost59 = mA.cr.seatHost;
        if (i === 59 || i === 60 || i === 72 || i === 85 || i === 110) {
          snaps.set(i, { sy: iA.cr.sy, cy: iA.cr.cy, bx: iA.bx, by: iA.by, bz: iA.bz, carry: iA.carry, putDown: iA.putDown });
        }
      }
      layer.dispose();
      return { snaps, motherHost59, phaseAOffCalls };
    };
    for (const paired of [false, true]) {
      const tag = paired ? 'paired' : 'update-only';
      const base = runHosted(false, paired);
      const cur = runHosted(true, paired);
      assert.equal(cur.phaseAOffCalls, 0, `${tag} hosted: 0 Phase A branchOffset reads`);
      assert.equal(cur.motherHost59, 30, `${tag} hosted: carrier 31 seated on host 30 at frame 59`);
      assert.ok(cur.snaps.get(59)!.carry !== 0 && cur.snaps.get(60)!.putDown, `${tag} hosted: put-down starts at 60`);
      assert.equal(cur.snaps.get(85)!.carry, 0, `${tag} hosted: infant independent by 85`);
      for (const frameIdx of [60, 72, 85, 110]) {
        const a = cur.snaps.get(frameIdx)!, b = base.snaps.get(frameIdx)!;
        assert.ok(Math.abs(a.sy - b.sy) < 1e-9, `${tag} hosted f=${frameIdx}: cr.sy err ${((a.sy - b.sy) * 1000).toFixed(6)} mm`);
        assert.ok(Math.abs(a.cy - b.cy) < 1e-9, `${tag} hosted f=${frameIdx}: cr.cy err ${((a.cy - b.cy) * 1000).toFixed(6)} mm`);
        const dXyz = Math.hypot(a.bx - b.bx, a.by - b.by, a.bz - b.bz);
        assert.ok(dXyz < 1e-9, `${tag} hosted f=${frameIdx}: rendered XYZ err ${(dXyz * 1000).toFixed(6)} mm`);
      }
    }
  }
});

test('R1-2 / R2-2: single-actor +12 m teleport resets kinetic history & suppresses limbContactMask across entire jump interval while neighbor keeps continuity', () => {
  installDom();
  const variants = [
    { name: '0.25 m/tick', stepM: 0.25, z0: -6, zeroStart: false, followCam: false },
    { name: '0.225 m/tick', stepM: 0.225, z0: -6, zeroStart: false, followCam: false },
    { name: 'zero-time following-cam (0,0,-2)', stepM: 0.225, z0: -2, zeroStart: true, followCam: true },
  ] as const;
  for (const v of variants) {
    const a1 = makeChimp(1, { position: [v.followCam ? 0 : -2, 0, v.z0], heading: 0, action: 'travel' });
    const a2 = makeChimp(2, { position: [2, 0, v.z0], heading: 0, action: 'travel' });
    const world = makeWorld([a1, a2]);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
    camera.position.set(0, 4, 8); camera.lookAt(0, 1, v.z0); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    const layer = createCreatures({
      scene, world, container: stubContainer(1440, 900),
      groundHeight: () => 0, treeAnchor: () => false, trunkAt: () => false,
    }) as DebugLayer;
    const frame: CreatureFrame = {
      dt: 1 / 60, elapsed: 0, selectedId: 1, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
      viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
    };
    let jumpFrames = 0, neighborContactsDuringJump = 0, ecoClock = 0, ticks = 0;
    for (let f = 0; f < 180; f++) {
      if (!v.zeroStart || f > 0) {
        ecoClock += (1 / 60) * 60;
        while (ecoClock >= 15 - 1e-9) {
          ecoClock = Math.max(0, ecoClock - 15);
          ticks++;
          world.tick = ticks;
          world.time += 15 / 3600;
          if (ticks === 8) a1.position[2] += 12; // single-actor +12 m teleport
          else a1.position[2] += v.stepM;
          a2.position[2] += v.stepM; // unaffected neighbor keeps walking smoothly
        }
      }
      frame.dt = v.zeroStart && f === 0 ? 0 : 1 / 60;
      frame.elapsed = v.zeroStart ? f / 60 : (f + 1) / 60;
      frame.subTick = ecoClock / 15;
      if (v.followCam) {
        camera.position.set(5, 2, a1.position[2]);
        camera.lookAt(0, 0.5, a1.position[2]);
        camera.updateMatrixWorld(); camera.updateProjectionMatrix();
      }
      layer.collectSupports(frame);
      layer.update(frame);
      const snap = layer.kinetic.snapshot;
      let r1: typeof snap.rows[number] | null = null, r2: typeof snap.rows[number] | null = null;
      for (let r = 0; r < snap.count; r++) {
        if (snap.rows[r].id === 1) r1 = snap.rows[r];
        if (snap.rows[r].id === 2) r2 = snap.rows[r];
      }
      assert.ok(r1 && r2, `${v.name} f=${f}: both actors published`);
      if (layer.debug.anim!(1)!.track.jumped) {
        jumpFrames++;
        assert.equal(r1.vz, 0, `${v.name} f=${f}: teleporting actor vz zeroed (got ${r1.vz})`);
        assert.equal(r1.limbContactMask, 0, `${v.name} f=${f}: jumped actor publishes limbContactMask === 0 (got ${r1.limbContactMask})`);
        assert.ok(Math.abs(r2.vz) > 0.1 && Math.abs(r2.vz) < 4, `${v.name} f=${f}: neighbor keeps continuous vz=${r2.vz.toFixed(3)}`);
        if (r2.limbContactMask > 0) neighborContactsDuringJump++;
      }
      if (ticks >= 3) {
        assert.ok(Math.abs(r1.vz) < 10 && Math.abs(r2.vz) < 10, `${v.name} tick=${ticks}: no velocity spike (${r1.vz}, ${r2.vz})`);
      }
    }
    assert.ok(jumpFrames >= (v.followCam ? 10 : 1), `${v.name}: observed jumped frames (${jumpFrames})`);
    if (!v.followCam) assert.ok(neighborContactsDuringJump > 0, `${v.name}: neighbor kept active limbContactMask during actor 1 jump`);
    layer.dispose();
  }
});

test('R1-3: concurrent two-actor rain display preserves per-actor drag endpoints, rain slap never sets fruit bit, dry charge emits dust without drum bit', () => {
  installDom();
  const d1 = makeChimp(1, { position: [-2, 0, -6], heading: 0, action: 'display', mood: 'aggressive' });
  const d2 = makeChimp(2, { position: [2, 0, -6], heading: Math.PI / 2, action: 'display', mood: 'aggressive' });
  const world = makeWorld([d1, d2]);
  world.environment.rain = 0.85;
  world.interactions.push(
    { id: 1, kind: 'rain-display', actorId: 1, targetId: -1, participants: [1], start: world.time, end: null, position: [-2, 0, -6], intensity: 0.9, troopId: 0 },
    { id: 2, kind: 'rain-display', actorId: 2, targetId: -1, participants: [2], start: world.time, end: null, position: [2, 0, -6], intensity: 0.9, troopId: 0 },
  );
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(0, 4, 8); camera.lookAt(0, 1, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: () => 0, treeAnchor: () => false, trunkAt: () => false,
  }) as DebugLayer;
  const frame: CreatureFrame = {
    dt: 1 / 60, elapsed: 0, selectedId: 1, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0.85, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  let sawConcurrentDrags = false;
  for (let f = 0; f < 420; f++) {
    if (f % 15 === 0) {
      world.tick++; world.time += 15 / 3600;
      d1.position[2] += 0.25; d1.heading = 0;
      d2.position[0] += 0.25; d2.heading = Math.PI / 2;
    }
    frame.elapsed = (f + 1) / 60;
    layer.collectSupports(frame);
    layer.update(frame);
    const snap = layer.kinetic.snapshot;
    // Rain slap must NEVER set EVENT.fruit (bit 128).
    for (let r = 0; r < snap.count; r++) {
      assert.equal(snap.rows[r].eventFlags & EVENT.fruit, 0, `f=${f}: rain display actor ${snap.rows[r].id} must not set EVENT.fruit`);
    }
    // Check concurrent ground-dragged prop wakes (radius ~ 0.08 * size, swept length > 0.5 m) for both actors.
    const w = snap.wakes;
    const a1 = layer.debug.anim!(1)!, a2 = layer.debug.anim!(2)!;
    let w1End: [number, number] | null = null, w2End: [number, number] | null = null;
    for (let i = 0; i < w.count; i++) {
      const o = i * RECORD_FLOATS;
      const rad = w.data[o + 6];
      if (Math.abs(rad - 0.08 * a1.morph.size) > 0.012 && Math.abs(rad - 0.08 * a2.morph.size) > 0.012) continue;
      const sx = w.data[o], sz = w.data[o + 1], ex = w.data[o + 2], ez = w.data[o + 3];
      if (Math.hypot(ex - sx, ez - sz) < 0.5) continue;
      const d1s = Math.hypot(sx - a1.bx, sz - a1.bz), d2s = Math.hypot(sx - a2.bx, sz - a2.bz);
      if (d1s < d2s) w1End = [ex - sx, ez - sz]; else w2End = [ex - sx, ez - sz];
    }
    if (w1End && w2End) {
      sawConcurrentDrags = true;
      // Actor 1 heads +Z (0 rad -> branch trails -Z) and Actor 2 heads +X (pi/2 rad -> branch trails -X): orthogonal > 1 m apart.
      const diff = Math.hypot(w1End[0] - w2End[0], w1End[1] - w2End[1]);
      assert.ok(diff > 1.0, `f=${f}: concurrent drag endpoints distinct (diff=${diff.toFixed(3)} m)`);
    }
  }
  assert.ok(sawConcurrentDrags, 'both simultaneous rain-display actors emitted distinct prop drag wakes');
  layer.dispose();

  // Dry charge emits BURST_KIND.dust (3) directly on the rising edge without synthesizing EVENT.drum (16).
  {
    const ch = makeChimp(3, { position: [0, 0, -6], heading: 0, action: 'rest', mood: 'aggressive' });
    const wDry = makeWorld([ch]);
    const sDry = new THREE.Scene();
    const lDry = createCreatures({
      scene: sDry, world: wDry, container: stubContainer(1440, 900),
      groundHeight: () => 0, treeAnchor: () => false, trunkAt: () => false,
    }) as DebugLayer;
    const fDry: CreatureFrame = { ...frame, selectedId: 3, rain: 0, elapsed: 0 };
    let sawDust = false, dryEco = 0, dryTicks = 0;
    for (let f = 0; f < 180; f++) {
      dryEco += (1 / 60) * 60;
      while (dryEco >= 15) {
        dryEco -= 15; dryTicks++; wDry.tick = dryTicks; wDry.time += 15 / 3600;
        if (dryTicks >= 2) { ch.action = 'charge'; ch.position[2] += 0.65; }
      }
      fDry.elapsed = (f + 1) / 60;
      fDry.subTick = dryEco / 15;
      lDry.collectSupports(fDry);
      lDry.update(fDry);
      const snap = lDry.kinetic.snapshot;
      for (let r = 0; r < snap.count; r++) assert.equal(snap.rows[r].eventFlags & EVENT.drum, 0, 'dry charge does not synthesize EVENT.drum');
      for (let b = 0; b < snap.bursts.count; b++) {
        if (snap.bursts.data[b * RECORD_FLOATS + 7] === BURST_KIND.dust) sawDust = true;
      }
    }
    assert.ok(sawDust, 'dry charge emitted BURST_KIND.dust directly');
    lDry.dispose();
  }
});

function qAngle(a: Float32Array, b: Float32Array): number {
  const la = Math.hypot(a[0], a[1], a[2], a[3]) || 1, lb = Math.hypot(b[0], b[1], b[2], b[3]) || 1;
  const dot = Math.min(1, Math.abs((a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) / (la * lb)));
  return 2 * Math.acos(dot);
}
function localBoneQuat(fq: Float32Array, bone: number): Float32Array {
  const po = PARENT[bone] * 4, bo = bone * 4;
  const px = -fq[po], py = -fq[po + 1], pz = -fq[po + 2], pw = fq[po + 3];
  const bx = fq[bo], by = fq[bo + 1], bz = fq[bo + 2], bw = fq[bo + 3];
  return new Float32Array([
    pw * bx + px * bw + py * bz - pz * by,
    pw * by - px * bz + py * bw + pz * bx,
    pw * bz + px * by - py * bx + pz * bw,
    pw * bw - px * bx - py * by - pz * bz,
  ]);
}
interface CrossRateSample { px: number; py: number; pz: number; ex: number; ey: number; ez: number; fkQ: Float32Array; locQ: Float32Array }
function runCrossRateWalk60x(ground: GroundFixture, hz: number, durS: number, paired: boolean) {
  installDom();
  const c = makeChimp(1, { position: [0, 0, -2], heading: 0, action: 'travel' });
  const world = makeWorld([c]);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  const tmpSurf = createContactSurface();
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: (x, z) => { ground.contactSurface(x, z, tmpSurf); return tmpSurf.y; },
    contactSurface: (x, z, out) => ground.contactSurface(x, z, out),
    treeAnchor: () => false, trunkAt: () => false,
  }) as DebugLayer;
  const dt = 1 / hz, rate = 60;
  const frame: CreatureFrame = {
    dt: 0, elapsed: 0, selectedId: 1, simRate: rate, playbackRate: rate, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  const FEET = [B.handL, B.handR, B.footL, B.footR], UARMS = [B.uarmL, B.uarmR, B.thighL, B.thighR];
  const tp = new Float32Array(3), tq = new Float32Array(4), orig = new Float64Array(4);
  const vTmp = new THREE.Vector3(), qTmp = new THREE.Quaternion();
  const samples = new Map<string, CrossRateSample>();
  const plantIdx = [0, 0, 0, 0], prevLocked = [0, 0, 0, 0];
  const prevPiv = [new Float64Array(3), new Float64Array(3), new Float64Array(3), new Float64Array(3)];
  let maxDrySkateMm = 0, maxWetSkateMm = 0, maxMissMm = 0;
  let elapsed = 0, ecoClock = 0, ticks = 0;
  const steps = Math.round(durS * hz);
  for (let i = 0; i <= steps; i++) {
    if (i > 0) {
      elapsed = i / hz;
      ecoClock += dt * rate;
      while (ecoClock >= 15 - 1e-9) {
        ecoClock = Math.max(0, ecoClock - 15);
        ticks++;
        world.tick = ticks;
        world.time = 10 + ticks * (15 / 3600);
        c.position[2] = -2 + ticks * 0.225;
      }
    }
    frame.dt = i === 0 ? 0 : dt;
    frame.elapsed = elapsed;
    frame.subTick = ecoClock / 15;
    camera.position.set(5, 2, c.position[2]);
    camera.lookAt(0, 0.5, c.position[2]);
    camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    if (paired) layer.collectSupports(frame);
    layer.update(frame);
    const a = layer.debug.anim!(1)!;
    orig[0] = a.bx; orig[1] = a.by; orig[2] = a.bz; orig[3] = a.lift;
    const step6 = Math.round(elapsed * 6);
    const onGrid = elapsed >= 1 - 1e-6 && Math.abs(elapsed - step6 / 6) < 1e-4;
    for (let l = 0; l < 4; l++) {
      const o16 = l * CS_STRIDE;
      const locked = a.locks[l].state === 1 && a.cc.s[o16 + CS.locked] > 0.5 && (a.ap.stanceMask & (1 << l)) !== 0 && a.out.v[PI.ik + l * 5 + 3] > 0.5 ? 1 : 0;
      if (locked && !prevLocked[l]) plantIdx[l]++;
      if (locked) {
        boneWorldAt(a.fk, a.bodyQ, orig, FEET[l], tp, tq);
        const oIk = PI.ik + l * 5, s = a.morph.size, q = a.bodyQ;
        qTmp.set(q[0], q[1], q[2], q[3]);
        vTmp.set(a.out.v[oIk] * s, a.out.v[oIk + 1] * s, a.out.v[oIk + 2] * s).applyQuaternion(qTmp);
        const rx = tp[0] - (vTmp.x + a.bx), ry = tp[1] - (vTmp.y + a.by), rz = tp[2] - (vTmp.z + a.bz);
        const missMm = Math.hypot(rx, ry, rz) * 1000;
        if (elapsed >= 1 && missMm > maxMissMm) maxMissMm = missMm;
        const px = a.locks[l].lx + rx, py = a.locks[l].ly + ry, pz = a.locks[l].lz + rz;
        if (prevLocked[l] && elapsed >= 1) {
          const skMm = Math.hypot(px - prevPiv[l][0], py - prevPiv[l][1], pz - prevPiv[l][2]) * 1000;
          if (a.cc.s[o16 + CS.kind] === 4) { if (skMm > maxWetSkateMm) maxWetSkateMm = skMm; }
          else { if (skMm > maxDrySkateMm) maxDrySkateMm = skMm; }
        }
        prevPiv[l][0] = px; prevPiv[l][1] = py; prevPiv[l][2] = pz;
        if (onGrid) {
          const fkQ = new Float32Array(4);
          boneWorldAt(a.fk, a.bodyQ, orig, UARMS[l], tq.subarray(0, 3), fkQ);
          const locQ = localBoneQuat(a.fk.q, UARMS[l]);
          const key = `${step6}:${l}:${plantIdx[l]}:${a.cc.s[o16 + CS.objectId]}`;
          samples.set(key, { px, py, pz, ex: tp[0], ey: tp[1], ez: tp[2], fkQ, locQ });
        }
      }
      prevLocked[l] = locked;
    }
  }
  layer.dispose();
  return { samples, maxDrySkateMm, maxWetSkateMm, maxMissMm };
}

test('R1-4 / R2-3 / GK-17: 30 Hz vs 144 Hz matched 60x parity on Flat, Bumps, Ford, and Log (<= 3 mm sep, <= 0.02 rad FK & local, < 1 mm skate & 3D miss)', () => {
  const cases = [
    { name: 'flat', mk: () => flatGround(), durS: 6 },
    { name: 'bumps', mk: () => bumpGround(0.04, 0.7), durS: 60 },
    { name: 'ford', mk: () => fordGround(), durS: 6 },
    { name: 'log', mk: () => logGround(), durS: 6 },
  ] as const;
  for (const tc of cases) {
    for (const paired of [false, true]) {
      const mode = paired ? 'paired' : 'update-only';
      const r30 = runCrossRateWalk60x(tc.mk(), 30, tc.durS, paired);
      const r144 = runCrossRateWalk60x(tc.mk(), 144, tc.durS, paired);
      const pivs: number[] = [], ends: number[] = [], fkRads: number[] = [], locRads: number[] = [];
      for (const [key, a] of r30.samples) {
        const b = r144.samples.get(key);
        if (!b) continue;
        pivs.push(Math.hypot(a.px - b.px, a.py - b.py, a.pz - b.pz) * 1000);
        ends.push(Math.hypot(a.ex - b.ex, a.ey - b.ey, a.ez - b.ez) * 1000);
        fkRads.push(qAngle(a.fkQ, b.fkQ));
        locRads.push(qAngle(a.locQ, b.locQ));
      }
      assert.ok(fkRads.length >= 60, `GK-17 (${tc.name}/${mode}): matched pairs ${fkRads.length} >= 60`);
      pivs.sort((x, y) => x - y); ends.sort((x, y) => x - y); fkRads.sort((x, y) => x - y); locRads.sort((x, y) => x - y);
      const idx = Math.floor(0.99 * fkRads.length);
      assert.ok(pivs[idx] <= 3.0, `GK-17 (${tc.name}/${mode}): pivot p99 ${pivs[idx].toFixed(3)} mm > 3.0 mm`);
      assert.ok(ends[idx] <= 3.0, `GK-17 (${tc.name}/${mode}): solved-end p99 ${ends[idx].toFixed(3)} mm > 3.0 mm`);
      assert.ok(fkRads[idx] <= 0.02, `GK-17 (${tc.name}/${mode}): FK upper-joint p99 ${fkRads[idx].toFixed(5)} rad > 0.02 rad`);
      assert.ok(locRads[idx] <= 0.02, `GK-17 (${tc.name}/${mode}): local upper-joint p99 ${locRads[idx].toFixed(5)} rad > 0.02 rad`);
      assert.ok(Math.max(r30.maxDrySkateMm, r144.maxDrySkateMm) < 1.0, `GK-17 (${tc.name}/${mode}): dry skate >= 1 mm`);
      assert.ok(Math.max(r30.maxWetSkateMm, r144.maxWetSkateMm) < 1.0, `GK-17 (${tc.name}/${mode}): wading skate >= 1 mm`);
      assert.ok(Math.max(r30.maxMissMm, r144.maxMissMm) < 1.0, `GK-17 (${tc.name}/${mode}): max 3D miss >= 1 mm`);
    }
  }
});
