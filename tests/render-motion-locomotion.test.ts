// End-to-end Wave 2 C2-E biomechanics integration tests through createCreatures (gates GK-1..GK-20, Phase A/B kinetic contract).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import type { Chimp, Tree, Troop, World } from '../src/types';
import { branchFrame, createCreatures, readBranch, type Anim, type CreatureFrame, type CreatureLayer } from '../src/render/creatures';
import { createContactSurface } from '../src/render/creatures/contact';
import { RELEASE_TAU } from '../src/render/creatures/gait';
import { GC } from '../src/render/creatures/idle';
import { EVENT, BURST_KIND, LOAD_IDS, LOAD_VALUES, RECORD_FLOATS, massKg } from '../src/render/creatures/kinetic';
import { B, PI, ROW, ROW_TEXELS, boneWorldAt } from '../src/render/creatures/rig';
import { createStage } from './helpers/creature-stage';
import { installDom, stubContainer } from './helpers/dom-stub';
import { bumpGround, flatGround, fordGround, slopeGround, type GroundFixture } from './helpers/ground-fixture';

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

  // 1b. Real bidirectional branch -> trunk and trunk -> branch transfer: 2 rows during blend, weights sum to 1, mass conserved < 0.01 kg.
  {
    const c = makeChimp(20, { position: [1.5, 6, -6], action: 'rest', targetId: 1 });
    const world = makeWorld([c], [tree]);
    const scene = new THREE.Scene();
    const layer = createCreatures({
      scene, world, container: stubContainer(1440, 900),
      groundHeight: () => 0,
      treeAnchor(_id, out) { out.set(0, 11, -6); return true; },
      trunkAt(_id, y, out) { out.set(0, y, -6, 0.35); return true; },
      branchAnchor(_id, _seed, top, axisRadius, center) { center?.set(1.5, 6, -6); top.set(1.5, 6.2, -6); axisRadius?.set(1, 0, 0, 0.12); return true; },
      limbInfo(_id, _seed, out) { out.ax = 0; out.ay = 6; out.az = -6; out.radius = 0.12; out.bx = 3; out.by = 6; out.bz = -6; out.lobeRadius = 0.2; out.u = 0.5; out.tipRadius = 0.05; out.objSlot = 0; out.limbIndex = 3; return true; },
    }) as DebugLayer;
    const f = baseFrame(); f.selectedId = 20; f.simRate = 15; f.playbackRate = 15;
    let sawB2T = false, sawT2B = false, ecoClock = 0, ticks = 0;
    for (let i = 0; i < 480; i++) {
      ecoClock += (1 / 60) * 15;
      while (ecoClock >= 15 - 1e-9) {
        ecoClock = Math.max(0, ecoClock - 15); ticks++; world.tick = ticks; world.time += 15 / 3600;
        if (ticks >= 2 && ticks < 5) { c.action = 'climb'; c.position[0] = 0.2; c.position[1] = Math.max(1.5, 6 - (ticks - 1) * 1.1); }
        else if (ticks >= 5) { c.action = 'rest'; c.position[0] = 1.5; c.position[1] = 6; }
      }
      f.elapsed = (i + 1) / 60;
      f.subTick = ecoClock / 15;
      const loads = layer.collectSupports(f);
      layer.update(f);
      const a = layer.debug.anim!(20)!;
      const kg = massKg(a.morph);
      let wSum = 0, kgSum = 0, hasBranch = false, hasTrunk = false;
      for (let r = 0; r < loads.count; r++) {
        if (loads.ids[r * LOAD_IDS] !== 20) continue;
        const limb = loads.ids[r * LOAD_IDS + 2];
        if (limb === 0) hasTrunk = true; else if (limb === 3) hasBranch = true;
        wSum += loads.values[r * LOAD_VALUES + 3];
        kgSum += loads.values[r * LOAD_VALUES + 1];
      }
      if (loads.count > 0) {
        assert.ok(Math.abs(wSum - 1) < 1e-4, `f=${i}: transfer weights sum to 1 (got ${wSum})`);
        assert.ok(Math.abs(kgSum - kg) < 0.01, `f=${i}: mass conserved (${kgSum.toFixed(3)} vs ${kg.toFixed(3)})`);
      }
      if (hasBranch && hasTrunk) { if (ticks < 5) sawB2T = true; else sawT2B = true; }
    }
    assert.ok(sawB2T, 'branch -> trunk transfer split across two support rows');
    assert.ok(sawT2B, 'trunk -> branch transfer split across two support rows');
    layer.dispose();
  }
});

test('R1-2: single-actor +12 m teleport resets only that actor kinetic history while neighbor keeps continuity', () => {
  installDom();
  const a1 = makeChimp(1, { position: [-2, 0, -6], heading: 0, action: 'travel' });
  const a2 = makeChimp(2, { position: [2, 0, -6], heading: 0, action: 'travel' });
  const world = makeWorld([a1, a2]);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(0, 4, 8); camera.lookAt(0, 1, -6); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: () => 0, treeAnchor: () => false, trunkAt: () => false,
  }) as DebugLayer;
  const frame: CreatureFrame = {
    dt: 1 / 60, elapsed: 0, selectedId: 1, simRate: 60, playbackRate: 60, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  let sawJumpFrame = false, ecoClock = 0, ticks = 0;
  for (let f = 0; f < 180; f++) {
    ecoClock += (1 / 60) * 60;
    while (ecoClock >= 15) {
      ecoClock -= 15;
      ticks++;
      world.tick = ticks;
      world.time += 15 / 3600;
      if (ticks === 8) a1.position[2] += 12; // single-actor +12 m teleport
      else a1.position[2] += 0.25;
      a2.position[2] += 0.25; // unaffected neighbor keeps walking smoothly
    }
    frame.elapsed = (f + 1) / 60;
    frame.subTick = ecoClock / 15;
    layer.collectSupports(frame);
    layer.update(frame);
    const snap = layer.kinetic.snapshot;
    let r1: typeof snap.rows[number] | null = null, r2: typeof snap.rows[number] | null = null;
    for (let r = 0; r < snap.count; r++) {
      if (snap.rows[r].id === 1) r1 = snap.rows[r];
      if (snap.rows[r].id === 2) r2 = snap.rows[r];
    }
    assert.ok(r1 && r2);
    if (layer.debug.anim!(1)!.track.jumped) {
      sawJumpFrame = true;
      assert.equal(r1.vz, 0, `teleporting actor vz zeroed (got ${r1.vz})`);
      assert.ok(Math.abs(r2.vz) > 0.1 && Math.abs(r2.vz) < 4, `unaffected neighbor keeps continuous vz=${r2.vz.toFixed(3)}`);
    }
    if (ticks >= 3) {
      assert.ok(Math.abs(r1.vz) < 10 && Math.abs(r2.vz) < 10, `no velocity spike at tick=${ticks}: r1.vz=${r1.vz}, r2.vz=${r2.vz}`);
    }
  }
  assert.ok(sawJumpFrame, 'observed single-actor teleport frame');
  layer.dispose();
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

function runCrossRateWalk(ground: GroundFixture, hz: number, durS: number) {
  installDom();
  const c = makeChimp(1, { position: [0, 0, -10], heading: 0, action: 'travel' });
  const world = makeWorld([c]);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1440 / 900, 0.05, 400);
  camera.position.set(16, 4, -4); camera.lookAt(0, 0, -4); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const tmpSurf = createContactSurface();
  const layer = createCreatures({
    scene, world, container: stubContainer(1440, 900),
    groundHeight: (x, z) => { ground.contactSurface(x, z, tmpSurf); return tmpSurf.y; },
    contactSurface: (x, z, out) => ground.contactSurface(x, z, out),
    treeAnchor: () => false, trunkAt: () => false,
  }) as DebugLayer;
  const frame: CreatureFrame = {
    dt: 1 / hz, elapsed: 0, selectedId: 1, simRate: 30, playbackRate: 30, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: 1440, viewH: 900, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  const steps = Math.round(durS * hz);
  const sampleEvery = Math.round(hz / 6); // 6 Hz common comparison timestamps (exact divisor of both 30 and 144)
  const samples: { t: number; contacts: Float64Array; uarmQ: Float64Array }[] = [];
  const FEET = [B.handL, B.handR, B.footL, B.footR], UARMS = [B.uarmL, B.uarmR, B.thighL, B.thighR];
  const tp = new Float32Array(3), tq = new Float32Array(4), orig = new Float64Array(4);
  const prevPos = new Float64Array(12), prevLocked = new Uint8Array(4), prevRep = new Int32Array(4);
  let maxDrySkateMm = 0, maxWetSkateMm = 0;
  let ecoClock = 0, ticks = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / hz;
    // simRate=30 => 15 eco s tick every 0.50 s (exact 15 frames at 30 Hz and 72 frames at 144 Hz).
    ecoClock += (1 / hz) * 30;
    while (ecoClock >= 15 - 1e-9) {
      ecoClock = Math.max(0, ecoClock - 15);
      ticks++;
      world.tick = ticks;
      world.time = 10 + ticks * (15 / 3600);
      c.position[2] = -10 + ticks * 0.5;
    }
    frame.elapsed = t;
    frame.subTick = ecoClock / 15;
    layer.update(frame);
    const a = layer.debug.anim!(1)!;
    orig[0] = a.bx; orig[1] = a.by; orig[2] = a.bz; orig[3] = a.lift;
    // Measure dry vs virtual-water (kind === 4) contact-lock skate (and 3D residual) during locked stance (state === 1).
    if (t > 2) {
      for (let l = 0; l < 4; l++) {
        const lk = a.locks[l];
        const locked = lk.state === 1 && a.cc.s[l * 16] > 0.5 && a.out.v[PI.contact + l] > 0.5 && a.out.v[PI.ik + l * 5 + 3] > 0.5;
        if (locked) {
          if (prevLocked[l] && lk.replants === prevRep[l]) {
            const dMm = Math.hypot(lk.lx - prevPos[l * 3], lk.ly - prevPos[l * 3 + 1], lk.lz - prevPos[l * 3 + 2]) * 1000;
            const kind = a.cc.s[l * 16 + 8];
            if (kind === 4) { if (dMm > maxWetSkateMm) maxWetSkateMm = dMm; }
            else { if (dMm > maxDrySkateMm) maxDrySkateMm = dMm; }
          }
          prevPos[l * 3] = lk.lx; prevPos[l * 3 + 1] = lk.ly; prevPos[l * 3 + 2] = lk.lz;
          prevLocked[l] = 1; prevRep[l] = lk.replants;
        } else prevLocked[l] = 0;
      }
    }
    if (t > 2 && i % sampleEvery === 0) {
      const contacts = new Float64Array(12), uarmQ = new Float64Array(16);
      for (let l = 0; l < 4; l++) {
        boneWorldAt(a.fk, a.bodyQ, orig, FEET[l], tp, tq);
        contacts[l * 3] = tp[0]; contacts[l * 3 + 1] = tp[1]; contacts[l * 3 + 2] = tp[2];
        const q4 = UARMS[l] * 4;
        uarmQ[l * 4] = a.fk.q[q4]; uarmQ[l * 4 + 1] = a.fk.q[q4 + 1]; uarmQ[l * 4 + 2] = a.fk.q[q4 + 2]; uarmQ[l * 4 + 3] = a.fk.q[q4 + 3];
      }
      samples.push({ t, contacts, uarmQ });
    }
  }
  layer.dispose();
  return { samples, maxDrySkateMm, maxWetSkateMm };
}

test('R1-4 / GK-17: 30 Hz vs 144 Hz cross-rate parity on flat and bumps (<= 3 mm contact sep, <= 0.02 rad upper-limb quat) & ford dry/water skate separation', () => {
  for (const [label, ground] of [['flat', flatGround()], ['bumps', bumpGround(0.04, 0.7)]] as const) {
    const r30 = runCrossRateWalk(ground, 30, 12);
    const r144 = runCrossRateWalk(ground, 144, 12);
    assert.equal(r30.samples.length, r144.samples.length);
    const seps: number[] = [], qDiffs: number[] = [];
    for (let i = 0; i < r30.samples.length; i++) {
      const a = r30.samples[i], b = r144.samples[i];
      for (let l = 0; l < 4; l++) {
        seps.push(Math.hypot(a.contacts[l * 3] - b.contacts[l * 3], a.contacts[l * 3 + 1] - b.contacts[l * 3 + 1], a.contacts[l * 3 + 2] - b.contacts[l * 3 + 2]) * 1000);
        const dot = Math.min(1, Math.abs(
          a.uarmQ[l * 4] * b.uarmQ[l * 4] + a.uarmQ[l * 4 + 1] * b.uarmQ[l * 4 + 1] +
          a.uarmQ[l * 4 + 2] * b.uarmQ[l * 4 + 2] + a.uarmQ[l * 4 + 3] * b.uarmQ[l * 4 + 3],
        ));
        qDiffs.push(2 * Math.acos(dot));
      }
    }
    seps.sort((x, y) => x - y); qDiffs.sort((x, y) => x - y);
    const p99Sep = seps[Math.floor(seps.length * 0.99)];
    const p99Q = qDiffs[Math.floor(qDiffs.length * 0.99)];
    assert.ok(p99Sep <= 3.0, `GK-17 (${label}): p99 3D contact separation ${p99Sep.toFixed(2)} mm > 3.0 mm`);
    assert.ok(p99Q <= 0.02, `GK-17 (${label}): p99 upper-limb quat angle ${p99Q.toFixed(4)} rad > 0.02 rad`);
    assert.ok(r30.maxDrySkateMm < 1.0, `GK-17 (${label}): dry-ground skate ${r30.maxDrySkateMm.toFixed(2)} mm`);
  }
  const ford = runCrossRateWalk(fordGround(), 60, 14);
  assert.ok(ford.maxDrySkateMm < 1.0, `ford dry-stone skate ${ford.maxDrySkateMm.toFixed(2)} mm`);
  assert.ok(Number.isFinite(ford.maxWetSkateMm), `ford virtual-water skate tracked separately (${ford.maxWetSkateMm.toFixed(2)} mm)`);
});
