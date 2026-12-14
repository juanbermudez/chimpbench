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
import { EVENT, LOAD_IDS, LOAD_VALUES, massKg } from '../src/render/creatures/kinetic';
import { B, ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { createStage } from './helpers/creature-stage';
import { installDom, stubContainer } from './helpers/dom-stub';
import { slopeGround } from './helpers/ground-fixture';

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
  assert.ok(sawGroomSdf, 'grooming pair resolved SDF surface contact on partner (GK-17)');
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

test('GK-3..GK-5 & contactSurfaceAt: walker on a 12-degree contactSurface slope pitches uphill and locks stance limbs', () => {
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
  let plantedFrames = 0, lockedLimbs = 0;
  for (let f = 0; f < 120; f++) {
    world.time += 1 / 3600;
    c.position[2] += 0.015;
    c.heading = 0;
    frame.elapsed = (f + 1) / 60;
    layer.update(frame);
    const a = layer.debug.anim!(1)!;
    if (a.planted) plantedFrames++;
    for (let l = 0; l < 4; l++) if (a.locks[l].state === 1) lockedLimbs++;
  }
  const a = layer.debug.anim!(1)!;
  assert.ok(contactCalls > 100, `ctx.contactSurface queried ${contactCalls} times`);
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
