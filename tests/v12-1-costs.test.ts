import assert from 'node:assert/strict';
import { test } from 'node:test';
import workingBase from '../data/presets/M6-W50.json';
import { protocolHash } from '../scripts/lib/protocol-hash';
import { buildTerminalBioMeta } from '../src/rl/bio-meta';
import { scorePreregisteredThreat } from '../src/rl/closed-loop-threats';
import { computeEnergyPhysics, readV12CostState, snapshotHomeostasis } from '../src/rl/reward';
import { TelemetryV12Accumulator } from '../src/rl/telemetry-v12';
import { VectorizedChimpEnv } from '../src/rl/vec-env';
import { V } from '../src/sim/candidates';
import { digestaCaps, ledgerOf } from '../src/sim/energy';
import { executeAction } from '../src/sim/execution';
import { paramsOf } from '../src/sim/params';
import { ix, TICK_HOURS } from '../src/sim/state';
import { createWorld } from '../src/simulation';
import type { World } from '../src/types';

const makeWorld = () => createWorld(9001, { profile: 'field', params: workingBase });

function emitCostFixtures() {
  const world = makeWorld();
  const [chimp] = world.chimps;
  const x = ix(chimp);
  const P = paramsOf(world);
  const ledger = ledgerOf(chimp, P);
  const [capF, capH] = digestaCaps(chimp, P);
  const daylight = [0, 0.03, 0.09999, 0.1, 1];
  let seed = 9001;
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const samples = Array.from({ length: 10_000 }, (_, i) => {
    world.environment.daylight = daylight[i % daylight.length];
    chimp.action = i % 2 === 0 ? 'nest' : 'rest';
    x.phase = chimp.action === 'nest' ? 2 : 0;
    x.v = V.NONE;
    chimp.hunger = random();
    chimp.social = random();
    chimp.injury = random();
    chimp.stress = random();
    x.affil = random();
    x.slp = random();
    x.heat = 2 * random() - 1;
    x.visibleOwn = i % 9;
    x.wat = { def: random() * 2000, in: 0, out: 0, oAt: 0, fAt: 0, mx: 0 };
    ledger.eAvg = 50 + 50 * random();
    ledger.dm = random() * capF;
    ledger.gut = ledger.dm * (0.5 + 4 * random());
    ledger.hind = capH * random();
    ledger.res = (random() * 3 - 1.5) * 24 * ledger.eAvg;
    const s = readV12CostState(world, chimp);
    const reference = 2.40 * s.energyDeficit + 1.40 * s.deficit + 0.60 * s.needKcal / 1500
      + 2.50 * s.cBuf + 8.00 * s.cBulk + 0.65 * s.cHind + 2.80 * s.waterDeficit + 2.20 * s.sleepDebt
      + 1.00 * s.thermalDebt + 4.00 * s.injury + 1.10 * s.lonelinessDeficit + 0.70 * s.stress
      + 1.80 * s.affilDef + 1.20 * s.vigilanceDebt + 0.45 * s.subTension + 0.90 * Number(s.nightExposed);
    const bio = buildTerminalBioMeta(world, chimp, snapshotHomeostasis(world, chimp));
    const dt = TICK_HOURS * (1 + i % 500);
    const bi = {
      dtH: dt,
      energyDefH: s.energyDeficit * dt, deficitH: s.deficit * dt, needKcalH: s.needKcal * dt,
      cBufH: s.cBuf * dt, cBulkH: s.cBulk * dt, cHindH: s.cHind * dt, waterDefH: s.waterDeficit * dt,
      sleepDebtH: s.sleepDebt * dt, thermalDebtH: s.thermalDebt * dt, injuryH: s.injury * dt,
      lonelinessH: s.lonelinessDeficit * dt, stressH: s.stress * dt, affilDefH: s.affilDef * dt,
      vigilanceH: s.vigilanceDebt * dt, subTensionH: s.subTension * dt, nightExposedH: Number(s.nightExposed) * dt,
    };
    return { bio, bi, reference };
  });
  process.stdout.write(JSON.stringify(samples));
}

if (process.argv.includes('--cost-fixtures')) {
  emitCostFixtures();
} else {
  test('Phase 0 preserves the frozen protocol hash', () => {
    assert.equal(protocolHash(), '215ed6ab282a57de');
  });

  test('row 4 buffer cost decreases on [-1, 1.25) and fig and drupe have zero bulk cost', () => {
    const world = makeWorld();
    const [chimp] = world.chimps;
    const P = paramsOf(world);
    const L = ledgerOf(chimp, P);
    L.dm = 0;
    L.gut = 0;
    L.eAvg = 75;
    let previous = Infinity;
    for (let i = 0; i <= 2250; i++) {
      L.res = (i / 1000 - 1) * 24 * L.eAvg;
      const { cBuf } = computeEnergyPhysics(world, chimp);
      assert.ok(cBuf < previous);
      previous = cBuf;
    }
    assert.equal(previous, 0);

    L.dm = digestaCaps(chimp, P)[0] * 0.1;
    for (const density of [1.7993, 1.2693, 1.25]) {
      L.gut = density * L.dm;
      assert.equal(computeEnergyPhysics(world, chimp).cBulk, 0);
    }
    L.gut = 1.24 * L.dm;
    assert.ok(computeEnergyPhysics(world, chimp).cBulk > 0);
  });

  test('row 4 unseen maternal coordinates have zero effect on local costs and metadata', () => {
    const world = makeWorld();
    const infant = world.chimps.find(c => c.stage === 'infant' && c.motherId > 0)!;
    const mother = world.chimps.find(c => c.id === infant.motherId)!;
    ix(infant).seen = [];
    ix(mother).seen = [];
    infant.action = 'rest';
    mother.action = 'rest';
    const infantPosition = [...infant.position];
    const motherPosition = [...mother.position];
    const sample = (c: typeof infant) => buildTerminalBioMeta(world, c, snapshotHomeostasis(world, c));
    const beforeInfant = sample(infant);
    const beforeMother = sample(mother);
    mother.position[0] += 400;
    assert.deepEqual(sample(infant), beforeInfant);
    mother.position[0] = motherPosition[0];
    infant.position[0] += 400;
    assert.deepEqual(sample(mother), beforeMother);
    assert.equal('matSep' in beforeInfant, false);
    assert.equal('guardSep' in beforeMother, false);
    assert.equal(infant.position[0] - infantPosition[0], 400);
  });

  test('row 4 all-sleep bouts owe zero affiliation and loneliness and deficits average across ticks', () => {
    const env = new VectorizedChimpEnv({ seeds: [9001], includeBioMeta: true, horizonDays: 1.5 });
    const probe = env as unknown as { worlds: [{ world: World }]; recordTickTelemetry(slot: { world: World }): void };
    const [slot] = probe.worlds;
    const { world } = slot;
    const [chimp] = world.chimps;
    for (const c of world.chimps) c.controller = c === chimp ? 'model' : 'rules';
    const x = ix(chimp);
    chimp.action = 'nest';
    chimp.social = 0;
    x.affil = 0;
    x.phase = 2;
    x.asl = 1;
    const L = ledgerOf(chimp, paramsOf(world));
    L.res = 0;
    x.wat = { def: 0, in: 0, out: 0, oAt: 0, fAt: 0, mx: 0 };
    world.environment.daylight = 1;
    const first = readV12CostState(world, chimp);
    probe.recordTickTelemetry(slot);
    world.environment.daylight = 0;
    L.res = -1000;
    x.wat.def = 1000;
    const second = readV12CostState(world, chimp);
    probe.recordTickTelemetry(slot);
    const integral = env.collectTerminalRewards()[0].boutIntegral!;
    assert.equal(integral.sleepH, 2 * TICK_HOURS);
    assert.equal(integral.affilDefH, 0);
    assert.equal(integral.lonelinessH, 0);
    const stats = env.getStats()[0];
    assert.equal(stats.meanEnergyDeficit, Math.round((first.energyDeficit + second.energyDeficit) * 500) / 1000);
    assert.equal(stats.meanWaterDeficit, Math.round((first.waterDeficit + second.waterDeficit) * 500) / 1000);
    chimp.action = 'rest';
    assert.equal(readV12CostState(world, chimp).affilDef, 0);
    world.environment.daylight = 1;
    assert.equal(readV12CostState(world, chimp).affilDef, 0.35);
    assert.equal(readV12CostState(world, chimp).lonelinessDeficit, 0.85);
  });

  test('row 7 plant-only shares and begs score zero, while meat events count once', () => {
    const world = makeWorld();
    const [actor, target] = world.chimps;
    const telemetry = new TelemetryV12Accumulator(world);
    actor.position = [...target.position];
    actor.targetId = target.id;
    const step = (action: 'share' | 'beg', variant: number) => {
      world.tick++;
      world.time = world.tick * TICK_HOURS;
      actor.action = action;
      ix(actor).v = variant;
      ix(actor).phase = 0;
      executeAction(world, actor);
      if (action === 'share') actor.action = 'rest';
      telemetry.observeTick(world, new Map());
      telemetry.observeTick(world, new Map());
    };
    step('share', V.PLANT);
    step('beg', V.PLANT);
    assert.deepEqual(world.interactions.filter(i => i.actorId === actor.id).map(i => i.kind), ['share', 'beg']);
    const plant = telemetry.finalize(world, 1).hunting;
    assert.equal(plant.meatShareEvents, 0);
    assert.equal(plant.meatBegEvents, 0);
    actor.carryingMeat = 0.2;
    target.carryingMeat = 0.2;
    step('share', V.MEAT);
    step('beg', V.MEAT);
    const meat = telemetry.finalize(world, 1).hunting;
    assert.equal(meat.meatShareEvents, 1);
    assert.equal(meat.meatBegEvents, 1);
  });

  test('row 7 swelling is party-local and infant milk is excluded from gut density', () => {
    const world = makeWorld();
    const male = world.chimps.find(c => c.sex === 'male' && c.age >= 15)!;
    const female = world.chimps.find(c => c.sex === 'female' && c.age >= 18 && c.troopId === male.troopId)!;
    const infant = world.chimps.find(c => c.stage === 'infant')!;
    for (const c of world.chimps) {
      c.controller = c === male || c === infant ? 'model' : 'rules';
      c.swelling = 0;
    }
    world.environment.daylight = 1;
    male.partyId = 100;
    female.partyId = 101;
    female.swelling = 1;
    const adultGut = ledgerOf(male, paramsOf(world));
    const infantGut = ledgerOf(infant, paramsOf(world));
    adultGut.dm = 100;
    adultGut.gut = 150;
    infantGut.dm = 10;
    infantGut.gut = 54;
    const telemetry = new TelemetryV12Accumulator(world);
    male.action = 'forage';
    telemetry.observeTick(world, new Map());
    female.partyId = male.partyId;
    male.action = 'rest';
    telemetry.observeTick(world, new Map());
    const report = telemetry.finalize(world, 1);
    assert.equal(report.matingAndRepro.maleForageShareNoSwollenDay, 1);
    assert.equal(report.matingAndRepro.maleForageShareSwollenDay, 0);
    assert.equal(report.foraging.meanGutDensityKcalG, 1.5);
  });

  test('row 7 preregistered snake and audience-conditioned playback outcomes', () => {
    const track = {
      maxApproachM: 0, alarmedInRange: false, monitoredInRange: false,
      fedWithin8M: false, vocalized: false, countercalled: false,
    };
    assert.ok(scorePreregisteredThreat('snake_model', { ...track, alarmedInRange: true }));
    assert.ok(scorePreregisteredThreat('snake_model', { ...track, monitoredInRange: true }));
    assert.equal(scorePreregisteredThreat('snake_model', { ...track, alarmedInRange: true, fedWithin8M: true }), false);
    assert.equal(scorePreregisteredThreat('snake_model', track), false);
    assert.ok(scorePreregisteredThreat('playback_small_party', track));
    assert.equal(scorePreregisteredThreat('playback_small_party', { ...track, vocalized: true }), false);
    assert.equal(scorePreregisteredThreat('playback_small_party', { ...track, maxApproachM: 5 }), false);
    assert.ok(scorePreregisteredThreat('playback_large_party', { ...track, maxApproachM: 5 }));
    assert.ok(scorePreregisteredThreat('playback_large_party', { ...track, vocalized: true, countercalled: true }));
    assert.equal(scorePreregisteredThreat('playback_large_party', { ...track, vocalized: true, maxApproachM: 4.99 }), false);
  });
}
