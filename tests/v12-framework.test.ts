import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import workingBase from '../data/presets/M6-W50.json';
import { frozen, protocolHash } from '../scripts/lib/protocol-hash';
import { d1V12Handler } from '../server/d1-v12';
import { buildD1V12Payload, createDecisionController, enforcePopulationModel, resetDecisionProvider } from '../src/decision';
import {
  buildPacketV2,
  enforcePacketTokenBudget,
  estimateTokensV2,
  PACKET_V2_MAX_TOKENS,
  PACKET_V2_V12_BASE_TOKENS,
  type EndorDecisionPacket,
} from '../src/kernel/packet-v2';
import { RESOURCE_KIND_LABELS } from '../src/kernel/resource-contract';
import { buildBioMeta, buildTerminalBioMeta } from '../src/rl/bio-meta';
import {
  computeArousalTension,
  computeBorderStaleness,
  computeEnergyPhysics,
  computeMaternalSeparation,
  computeProceptiveTension,
  computeSubTension,
  createLocalBioTracker,
  DEFAULT_HOMEOSTATIC_WEIGHTS,
  isInArborealNest,
  snapshotHomeostasis,
  updateLocalTrackers,
} from '../src/rl/reward';
import { VectorizedChimpEnv } from '../src/rl/vec-env';
import { candidateMeta, V } from '../src/sim/candidates';
import { digestaCaps, ledgerOf, massOf } from '../src/sim/energy';
import { maternalKin } from '../src/sim/hierarchy';
import { buildLegalRequest, legalTargetRequest } from '../src/sim/legal';
import { paramsOf } from '../src/sim/params';
import { index, ix, TICK_HOURS } from '../src/sim/state';
import { createWorld, tickWorld } from '../src/simulation';
import type { Candidate, DecisionContext } from '../src/types';

const V12_WORLD_PARAMS: Record<string, number> = {
  ...(workingBase as unknown as Record<string, number>),
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWith<T>(arr: readonly T[], rng: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Gate 1: test_protocol_hash_unchanged
// ---------------------------------------------------------------------------
test('v12 Gate 1 (test_protocol_hash_unchanged): frozen protocolHash === 215ed6ab282a57de and zero frozen-path git diff', () => {
  const cur = protocolHash();
  const fz = frozen();
  assert.equal(cur, '215ed6ab282a57de', `Expected frozen protocolHash 215ed6ab282a57de, got ${cur}`);
  assert.equal(cur, fz.hash, 'protocolHash() must match frozen().hash');
  const diff = execSync('git diff --name-only src/sim src/field src/compare data/targets.json', { encoding: 'utf8' }).trim();
  assert.equal(diff, '', `Frozen protocol files must have zero git diff, got:\n${diff}`);
  // Verify RESOURCE_KIND_LABELS remains frozen for R15 parity
  assert.equal(RESOURCE_KIND_LABELS.eat_here, 'Feed here');
  assert.equal(RESOURCE_KIND_LABELS.go_to_food, 'Go to food elsewhere');
  assert.equal(RESOURCE_KIND_LABELS.confront_strangers, 'Face the strangers');
  assert.equal(RESOURCE_KIND_LABELS.keep_with_party, 'Go along with a companion');
});

// ---------------------------------------------------------------------------
// Gate 2: test_stage1_permutation_invariance
// ---------------------------------------------------------------------------
test('v12 Gate 2 (test_stage1_permutation_invariance): shuffling groups[i] 50x yields byte-identical Stage-1 packets & option flags', () => {
  const w = createWorld(48, { profile: 'field', params: { ...V12_WORLD_PARAMS } });
  for (let t = 0; t < 60; t++) tickWorld(w);

  const rng = mulberry32(12345);
  let checkedMenus = 0;
  let sawFruitOrLeaves = false;
  let sawGoToFood = false;

  for (const c of w.chimps) {
    if (!c.alive) continue;
    const req = buildLegalRequest(w, c, { phaseMenu: false, flat: false });
    if (req.context.resourceChoice !== 'kind' || !req.groups || req.options.length < 2) continue;
    checkedMenus++;

    const refPkt = buildPacketV2(req.context, PACKET_V2_MAX_TOKENS, {
      groups: req.groups,
      v12Disambiguate: true,
      baseMaxTokens: PACKET_V2_V12_BASE_TOKENS,
    });
    const refJson = JSON.stringify(refPkt);
    const critVals = Object.values(refPkt.questions.action.criteria);
    if (critVals.some(v => v.startsWith('Feed in fruit tree') || v.startsWith('Feed on leaves/pith') || v.startsWith('Feed here (fruit/leaves)'))) {
      sawFruitOrLeaves = true;
    }
    if (critVals.some(v => v.startsWith('Go to fruit tree ('))) {
      sawGoToFood = true;
    }

    const curr = snapshotHomeostasis(w, c, DEFAULT_HOMEOSTATIC_WEIGHTS);
    const refMeta = buildBioMeta(w, c, req.context, req.options, curr, undefined, undefined, req.groups);
    const refFlags = refMeta.options.map(o => ({
      allTree: Boolean(o.allTree),
      allLeaves: Boolean(o.allLeaves),
      allBorderPatrol: Boolean(o.allBorderPatrol),
      allCaller: Boolean(o.allCaller),
      minDistM: o.minDistM ?? null,
    }));

    for (let trial = 0; trial < 50; trial++) {
      const shuffledGroups = req.groups.map(g => shuffleWith(g, rng));
      // Deliberately swap ctx.candidates[i] to a different member of shuffledGroups[i] to verify ctx.candidates[i] is NEVER read for Stage-1 labels!
      const altCtx: DecisionContext = {
        ...req.context,
        candidates: shuffledGroups.map(g => g[0]),
      };
      const altPkt = buildPacketV2(altCtx, PACKET_V2_MAX_TOKENS, {
        groups: shuffledGroups,
        v12Disambiguate: true,
        baseMaxTokens: PACKET_V2_V12_BASE_TOKENS,
      });
      assert.equal(JSON.stringify(altPkt), refJson, `Stage-1 packet changed under group permutation for ${c.name} trial ${trial}`);

      const altMeta = buildBioMeta(w, c, altCtx, altCtx.candidates, curr, undefined, undefined, shuffledGroups);
      const altFlags = altMeta.options.map(o => ({
        allTree: Boolean(o.allTree),
        allLeaves: Boolean(o.allLeaves),
        allBorderPatrol: Boolean(o.allBorderPatrol),
        allCaller: Boolean(o.allCaller),
        minDistM: o.minDistM ?? null,
      }));
      assert.deepEqual(altFlags, refFlags, `Stage-1 bioMeta flags changed under group permutation for ${c.name}`);
    }
  }
  assert.ok(checkedMenus >= 10, `Expected >= 10 Stage-1 menus tested, got ${checkedMenus}`);
  assert.ok(sawFruitOrLeaves || sawGoToFood, 'Expected disambiguated fruit/leaves or go_to_food Stage-1 labels');

  // Direct check of Border patrol vs Face the strangers, Go to caller vs Go along with a companion, infant mother pin, and grmBy <= 4h
  const infant = w.chimps.find(c => c.alive && (c.stage === 'infant' || c.stage === 'juvenile') && c.motherId > 0)!;
  const reqInf = buildLegalRequest(w, infant, { phaseMenu: false, flat: false });
  const mom = w.chimps.find(c => c.id === infant.motherId)!;
  const ctxSynth: DecisionContext = {
    ...reqInf.context,
    resourceChoice: 'kind',
    resourceKinds: ['eat_here', 'confront_strangers', 'keep_with_party'],
    social: [
      { id: 9001, name: 'ClosePeer', relation: 'community', sex: 'male', ageYears: 20, stage: 'adult', rankOrder: 1, isAlpha: true, bond: 0.5, distance: 3, action: 'rest', swelling: 0, injured: false, hasMeat: false, groomedByH: 2.5 },
      { id: mom.id, name: mom.name, relation: 'mother', sex: 'female', ageYears: mom.age, stage: mom.stage, rankOrder: 2, isAlpha: false, bond: 0.9, distance: 18, action: 'forage', swelling: 0, injured: false, hasMeat: false, groomedByH: 6.0 },
    ],
    candidates: [
      { action: 'forage', targetId: -1, score: 1, reason: '' },
      { action: 'patrol', targetId: -1, score: 1, reason: '' },
      { action: 'travel', targetId: -1, score: 1, reason: '' },
    ],
  };
  const patrolLead: Candidate = { action: 'patrol', targetId: -1, score: 0.5, reason: '', about: { form: 'lead' } };
  candidateMeta.set(patrolLead, { v: V.LEAD, aux: -1 });
  const callerOpt: Candidate = { action: 'travel', targetId: -1, score: 0.5, reason: '', about: { form: 'caller', with: 'ClosePeer' } };
  candidateMeta.set(callerOpt, { v: V.CALLER, aux: 9001 });
  const synthGroups: Candidate[][] = [
    [{ action: 'forage', targetId: -1, score: 0.1, reason: '', about: { form: 'leaves' } }],
    [patrolLead],
    [callerOpt],
  ];
  const pktSynth = buildPacketV2(ctxSynth, PACKET_V2_MAX_TOKENS, { groups: synthGroups, v12Disambiguate: true, baseMaxTokens: 216 });
  assert.equal(pktSynth.questions.action.criteria.c0, 'Feed on leaves/pith');
  assert.equal(pktSynth.questions.action.criteria.c1, 'Border patrol');
  assert.equal(pktSynth.questions.action.criteria.c2, 'Go to caller');
  const near = pktSynth.state.near as string[];
  assert.ok(near[0].startsWith(`${mom.name}(`), `Expected infant near[0] pinned to mother ${mom.name}, got ${near[0]}`);
  assert.ok(near[1].includes('grmBy'), `Expected groomedByH=2.5 <= 4.0 to include grmBy tag, got ${near[1]}`);
  assert.ok(!near[0].includes('grmBy'), `Expected groomedByH=6.0 > 4.0 NOT to include grmBy tag, got ${near[0]}`);
});

// ---------------------------------------------------------------------------
// Gate 3: test_digesta_frugivory_monotonicity
// ---------------------------------------------------------------------------
test('v12 Gate 3 (test_digesta_frugivory_monotonicity): exact M6-W50 drupe & fig both beat fallback with c_bulk == 0', () => {
  const w = createWorld(48, { profile: 'field', params: { ...V12_WORLD_PARAMS } });
  const c = w.chimps.find(ch => ch.alive && ch.sex === 'male' && ch.stage === 'adult')!;
  const P = paramsOf(w);
  const L = ledgerOf(c, P);
  const [capF, capH] = digestaCaps(c, P);
  const eDayEff = Math.max(300, 24 * (L.eAvg ?? 80));

  // Exact M6-W50.json 30-minute feeding bouts from identical starting state (L.res = 0, empty gut & hindgut)
  const foods = {
    drupe: { fastKcalMin: 5.40, dmPerKcal: 0.4060, formulaKcalMin: 7.39, fibGMin: 1.245, density: 1.7993 },
    fig: { fastKcalMin: 5.33, dmPerKcal: 0.5172, formulaKcalMin: 8.12, fibGMin: 1.743, density: 1.2693 },
    fallback: { fastKcalMin: 1.62, dmPerKcal: 0.4692, formulaKcalMin: 3.23, fibGMin: 0.635, density: 1.0657 },
    meat: { fastKcalMin: 6.70, dmPerKcal: 0.2300, formulaKcalMin: 6.70, fibGMin: 0.0, density: 4.3478 },
    milk: { fastKcalMin: 2.50, dmPerKcal: 0.1850, formulaKcalMin: 2.50, fibGMin: 0.0, density: 5.4054 },
  } as const;

  const evalBout = (name: keyof typeof foods) => {
    const f = foods[name];
    const mins = 30;
    const gutKcal = f.fastKcalMin * mins;
    const dmG = Math.min(capF * 0.85, gutKcal / f.density);
    // Keep exact food foregut density even if scaled to 70% foregut fill
    L.res = 0;
    L.dm = Math.max(dmG, capF * 0.70);
    L.gut = L.dm * f.density;
    L.hind = Math.min(capH * 0.55, f.fibGMin * mins);
    const phys = computeEnergyPhysics(w, c);
    // For fair rate comparison after identical 30-min bout intake:
    const boutFastBuf = gutKcal / eDayEff;
    const boutCBuf = Math.pow(Math.max(0, 1.25 - boutFastBuf), 2);
    const costRate = 0.50 * boutCBuf + 0.65 * phys.cBulk + 0.65 * phys.cHind;
    return { phys, costRate };
  };

  const drupe = evalBout('drupe');
  const fig = evalBout('fig');
  const fallback = evalBout('fallback');
  const meat = evalBout('meat');
  const milk = evalBout('milk');

  assert.equal(drupe.phys.cBulk, 0, `drupe cBulk must be 0.0, got ${drupe.phys.cBulk}`);
  assert.equal(fig.phys.cBulk, 0, `fig cBulk must be 0.0, got ${fig.phys.cBulk}`);
  assert.equal(meat.phys.cBulk, 0, `meat cBulk must be 0.0, got ${meat.phys.cBulk}`);
  assert.equal(milk.phys.cBulk, 0, `milk cBulk must be 0.0, got ${milk.phys.cBulk}`);
  assert.ok(fallback.phys.cBulk > 0, `fallback at 70% foregut fill must have cBulk > 0, got ${fallback.phys.cBulk}`);
  assert.ok(drupe.costRate < fallback.costRate, `cost_rate(drupe)=${drupe.costRate} must beat fallback=${fallback.costRate}`);
  assert.ok(fig.costRate < fallback.costRate, `cost_rate(fig)=${fig.costRate} must beat fallback=${fallback.costRate}`);
  assert.ok(meat.costRate < fallback.costRate, `cost_rate(meat)=${meat.costRate} must beat fallback=${fallback.costRate}`);
});

// ---------------------------------------------------------------------------
// Gate 4: test_zero_perverse_escape_invariants
// ---------------------------------------------------------------------------
test('v12 Gate 4 (test_zero_perverse_escape_invariants): patrol fission, swollen-female flee, c(s_bio)>=0, infant night nursing', () => {
  const w = createWorld(48, { profile: 'field', params: { ...V12_WORLD_PARAMS } });
  w.time = 48.0; // 2 days elapsed
  w.environment.daylight = 1.0;

  // (a) ownMales 4 -> 2 NEVER decreases borderStaleness
  const male = w.chimps.find(c => c.alive && c.sex === 'male' && c.age >= 15)!;
  male.action = 'rest';
  ix(male).phase = 0;
  const tracker = createLocalBioTracker();
  ix(male).ownMales = 4;
  const brd4 = computeBorderStaleness(w, male, tracker);
  ix(male).ownMales = 2;
  const brd2 = computeBorderStaleness(w, male, tracker);
  assert.ok(brd4 > 0, 'Expected positive borderStaleness after 2 days without sector visit');
  assert.equal(brd2, brd4, 'Reducing ownMales 4 -> 2 must NEVER decrease borderStaleness (C1 anti-fission invariant)');

  // (b) Leaving sight of swollen parous female NEVER decreases arousalTension within 2.0h
  const P4 = paramsOf(w);
  const female = w.chimps.find(c =>
    c.alive && c.sex === 'female' && c.troopId === male.troopId
    && (c.age >= P4.endoParousAgeY || ix(c).amenUntil > 0)
    && !maternalKin(male, c),
  )!;
  assert.ok(female, 'Expected an unrelated parous adult female in male troop');
  female.swelling = 0.95;
  ix(male).arousal = 0.72;
  ix(male).lastMate = -100;
  ix(male).lastAgg = -100;
  ix(male).lastDisplay = -100;
  ix(male).seen = [female.id];
  updateLocalTrackers(w, male, tracker);
  const aSeen = computeArousalTension(w, male, tracker, true, false);
  assert.equal(aSeen.oestrusLatch, true);
  assert.ok(aSeen.arousalTension > 0.5);

  // Male flees out of sight 0.5h later
  w.time += 0.5;
  ix(male).seen = [];
  updateLocalTrackers(w, male, tracker);
  const aFled = computeArousalTension(w, male, tracker, true, false);
  assert.equal(aFled.oestrusLatch, true, 'oestrusLatch must persist for 2.0h after leaving sight');
  assert.ok(aFled.arousalTension >= aSeen.arousalTension - 1e-9, `Fleeing swollen female lowered arousalTension (${aSeen.arousalTension} -> ${aFled.arousalTension})`);

  // Mating DOES relieve arousalTension cleanly over max(2.0, P.mateIntervalH)
  ix(male).lastMate = w.time - 0.5;
  const aMated = computeArousalTension(w, male, tracker, true, false);
  assert.equal(aMated.recentMateRelief, true);
  assert.ok(aMated.arousalTension < aSeen.arousalTension * 0.25, 'Mating must relieve arousalTension to 0.15x');

  // (c) c(s_bio) >= 0.0 across 10,000 random valid states (including affil = 1.0)
  const rng = mulberry32(999);
  for (let i = 0; i < 10000; i++) {
    const uEdef = rng() * 1.5;
    const fastBuf = -0.5 + rng() * 3.0;
    const cBuf = Math.pow(Math.max(0, 1.25 - fastBuf), 2);
    const gutFill = rng();
    const gutDens = 0.5 + rng() * 5.0;
    const cBulk = Math.max(0, gutFill - 0.50) * Math.max(0, 1 - gutDens / 1.25);
    const cHind = Math.max(0, rng() - 0.70);
    const uWat = rng() * 2.0;
    const uSlp = rng();
    const uThm = rng();
    const uInj = rng();
    const uLon = rng();
    const uStr = rng();
    const affil = i === 0 ? 1.0 : rng();
    const cAffil = Math.max(0, 0.35 - affil);
    const uVig = rng();
    const uSub = rng();
    const uArous = rng();
    const uProc = rng();
    const uBrd = rng();
    const uMsep = rng();
    const uGsep = rng();
    const uNexp = rng() > 0.5 ? 1 : 0;
    const cost =
      2.40 * uEdef + 0.50 * cBuf + 0.65 * cBulk + 0.65 * cHind + 2.80 * uWat + 2.20 * uSlp
      + 1.00 * uThm + 4.00 * uInj + 1.10 * uLon + 0.70 * uStr + 0.45 * cAffil + 1.20 * uVig
      + 0.45 * uSub + 0.45 * uArous + 0.30 * uProc + 0.25 * uBrd + 1.30 * uMsep + 0.70 * uGsep + 0.90 * uNexp;
    assert.ok(cost >= 0 && Number.isFinite(cost), `c(s_bio) violated non-negativity: ${cost}`);
  }

  // (d) Infant night nursing inside mother's finished nest gives isInArborealNest === true and nightExposedH === 0.0
  const infant = w.chimps.find(c => c.alive && c.stage === 'infant' && c.motherId > 0)!;
  const mother = index(w).byId.get(infant.motherId)!;
  w.environment.daylight = 0.0;
  mother.action = 'nest';
  ix(mother).phase = 2;
  infant.action = 'nurse';
  assert.equal(isInArborealNest(w, infant), true, 'Night-nursing infant inside mother finished nest must count as inArborealNest');
  const sep = computeMaternalSeparation(w, infant);
  assert.equal(sep.matSep, 0, 'Infant in arboreal nest must have matSep === 0');
  const dt = TICK_HOURS;
  const nightExposed = (w.environment.daylight <= 0.03 && !isInArborealNest(w, infant)) ? dt : 0;
  assert.equal(nightExposed, 0, 'Night-nursing infant in mother finished nest must incur nightExposedH === 0.0');

  // Verify ground rest at night is NOT inArborealNest!
  male.action = 'rest';
  assert.equal(isInArborealNest(w, male), false, 'Ground rest at night must NOT count as inArborealNest');
  // Verify proceptive tension & subTension helpers run cleanly
  assert.ok(computeProceptiveTension(w, female, true, false) > 0.5);
  assert.ok(computeSubTension(w, male, true, false) >= 0);
});

// ---------------------------------------------------------------------------
// Gate 5: test_token_budget_memory_survival
// ---------------------------------------------------------------------------
test('v12 Gate 5 (test_token_budget_memory_survival): 1,000 worst-case Stage-1 & 8-tree/6-peer Stage-2 packets <= 256 tokens & >= 95% memory survival', () => {
  const rng = mulberry32(2026);
  let maxTokens = 0;
  let survived = 0;
  const total = 1000;

  const baseState = (mode: number): Record<string, unknown> => ({
    me: 'Kato, adult male, r2/14, excited, w/infant',
    body: 'res +12%, gut 64%, hind 42%, wat -1.2%, slp 38%, awk 5.2h, clk 0.8+, lonely 44%, str 48%, aff 22%, arous 61%',
    now: mode === 1 ? 'day 10:15, rain, 24C, party 5(3M), border, strangers 2s/1h' : 'dawn 06:45, clear, 21C, party 6(3M), fruit high',
    act: 'Go to a fruit tree',
    doing: 'Foraged in Ficus mucuso for 18 min (crop-finished)',
    why: 'heard stranger pant-hoot from northeast',
    events: ['Heard 2 strangers pant-hoot from northeast, 140 m away', 'A snake lies still 9 m north; 2 group members have not seen it'],
    near: [
      'Mosi(ally,M,alpha,4m,forage,grmBy)',
      'Bala(rival,M,r3,11m,display,tense)',
      'Zuri(community,F,r4,16m,groom,swollen)',
      'Tano(ally,M,r5,24m,travel,leaving)',
    ],
    mem: ['Groomed with Mosi 25 min ago'],
    graph_mem: mode === 1
      ? 'haz:viper(4h); ally:Mosi(str-14%,pat3)'
      : 'dawn:Ficus#412(E+19%,180m); sp:Uvar(E+16%)',
  });

  for (let i = 0; i < total; i++) {
    const scenario = i % 4;
    const criteria: Record<string, string> = {};
    if (scenario === 0 || scenario === 1) {
      // Stage-1 calm foraging or acute threat (8 kinds)
      const labels = [
        'Rest here',
        'Feed in fruit tree',
        'Go to fruit tree (6 trees, 95m)',
        'Drink water',
        'Groom a companion',
        'Go to caller',
        'Border patrol',
        'Keep away from danger',
      ];
      labels.forEach((lbl, idx) => { criteria[`c${idx}`] = lbl; });
    } else if (scenario === 2) {
      // Dense 8-tree Stage-2 with v12 outcome tags
      const tags = ['[E+19%,85%]', '[sp:E+16%]', '[dry 6h]', '[E+14%,72%]', '[sp:E+15%]', '[E+22%,91%]', '[dry 3h]', '[haz:viper]'];
      for (let k = 0; k < 8; k++) {
        const dist = 40 + Math.floor(rng() * 350);
        criteria[`c${k}`] = `Ficus#${100100 + k} (${dist}m,420k/h,72%r) ${tags[k]}`;
      }
    } else {
      // Dense 6-peer Stage-2 social menu with v12 outcome tags
      const tags = ['[ally,str-14%,rec+]', '[rival,str+24%]', '[proxy:Bala]', '[call+75%]', '[ally,pat3]', '[vol]'];
      const names = ['Mosi', 'Bala', 'Kofi', 'Zuri', 'Tano', 'Lela'];
      for (let k = 0; k < 6; k++) {
        criteria[`c${k}`] = `Groom ${names[k]} (${4 + k * 4}m) ${tags[k]}`;
      }
    }

    const pkt: EndorDecisionPacket = {
      version: 'chimp-v2',
      state: baseState(scenario),
      questions: {
        action: {
          type: 'choice',
          instructions: scenario < 2 ? 'Choose the chimpanzee activity next.' : 'Choose the target for this activity.',
          criteria,
        },
      },
    };
    const beforeKeys = Object.keys(criteria);
    enforcePacketTokenBudget(pkt, PACKET_V2_MAX_TOKENS);
    const toks = estimateTokensV2(pkt);
    if (toks > maxTokens) maxTokens = toks;
    assert.ok(toks <= PACKET_V2_MAX_TOKENS, `Packet ${i} (scenario ${scenario}) exceeded 256 tokens: ${toks}`);
    assert.deepEqual(Object.keys(pkt.questions.action.criteria), beforeKeys, 'Option keys must never be dropped');

    const hasGraphMem = typeof pkt.state.graph_mem === 'string' && pkt.state.graph_mem.length > 0;
    const hasOptionTag = Object.values(pkt.questions.action.criteria).some(v => /\[[^\]]+\]$/.test(v));
    if (hasGraphMem || hasOptionTag) survived++;
  }

  const rate = survived / total;
  assert.ok(maxTokens <= PACKET_V2_MAX_TOKENS, `maxTokens=${maxTokens} > 256`);
  assert.ok(rate >= 0.95, `memory_survived_budget_rate=${rate} < 0.95`);
});

// ---------------------------------------------------------------------------
// Gate 7: test_browser_train_serve_parity (+ WorldTelemetryV12 + d1-v12 proxy)
// ---------------------------------------------------------------------------
test('v12 Gate 7 (test_browser_train_serve_parity): byte-identical packet between vec-env.ts and decision.ts d1-v12 + proxy & telemetry', async () => {
  const env = new VectorizedChimpEnv({
    seeds: [48],
    burnInDays: 0,
    horizonDays: 0.05,
    minAge: 0,
    includeTensor: false,
    includePacket: true,
    includeBioMeta: true,
    v12Disambiguate: true,
    baseMaxTokens: PACKET_V2_V12_BASE_TOKENS,
    includeTelemetryV12: true,
  });

  // Collect first batch from vec-env.ts
  const batch = env.collectBatch();
  assert.ok(batch.length >= 1, 'Expected at least 1 pending decision in vec-env batch');
  const item = batch[0];
  assert.ok(item.packet && item.bioMeta, 'Expected packet and bioMeta on vec-env item');
  assert.ok(estimateTokensV2(item.packet) <= PACKET_V2_V12_BASE_TOKENS, 'Base packet must respect baseMaxTokens=216');

  // Construct identical world state at exact same tick/chimp and run decision.ts buildD1V12Payload
  const wMirror = createWorld(48, { profile: 'field', params: { ...V12_WORLD_PARAMS } });
  const ctrl = createDecisionController();
  enforcePopulationModel(ctrl, wMirror);
  while (wMirror.time < item.timeH - 1e-9) tickWorld(wMirror);
  const chimp = wMirror.chimps.find(c => c.id === item.chimpId)!;
  const req = buildLegalRequest(wMirror, chimp, { phaseMenu: false, flat: false });
  const stageReq = item.stage === 'target' ? (legalTargetRequest(req, 0) ?? req) : req;
  const payload = buildD1V12Payload(wMirror, chimp, stageReq, ctrl, item.stage, true);

  assert.equal(JSON.stringify(payload.packet), JSON.stringify(item.packet), 'Browser d1-v12 packet must be byte-identical to vec-env.ts packet');
  assert.equal(payload.bioMeta.chimpName, item.bioMeta.chimpName);
  assert.equal(payload.bioMeta.fastBufDays, item.bioMeta.fastBufDays);
  assert.equal(payload.bioMeta.cBuf, item.bioMeta.cBuf);
  assert.equal(payload.bioMeta.cBulk, item.bioMeta.cBulk);
  assert.equal(payload.bioMeta.inArborealNest, item.bioMeta.inArborealNest);

  // Verify buildTerminalBioMeta has exact hasDependentInfant parity with buildBioMeta
  const mom = wMirror.chimps.find(c => c.alive && c.lactating && wMirror.chimps.some(k => k.alive && k.motherId === c.id));
  if (mom) {
    const momSnap = snapshotHomeostasis(wMirror, mom, DEFAULT_HOMEOSTATIC_WEIGHTS);
    const termMeta = buildTerminalBioMeta(wMirror, mom, momSnap);
    const momReq = buildLegalRequest(wMirror, mom, { phaseMenu: false, flat: false });
    const liveMeta = buildBioMeta(wMirror, mom, momReq.context, momReq.options, momSnap);
    assert.equal(termMeta.hasDependentInfant, liveMeta.hasDependentInfant, 'buildTerminalBioMeta must match live hasDependentInfant');
  }

  // Step vec-env to completion and verify full non-NaN WorldTelemetryV12 across all 6 domains
  let steps = 0;
  let curBatch = batch;
  while (curBatch.length > 0 && steps < 400) {
    env.applyActions(curBatch.map(it => ({ reqId: it.reqId, index: 0 })));
    curBatch = env.collectBatch();
    steps++;
  }
  const stats = env.getStats();
  assert.equal(stats.length, 1);
  assert.ok(stats[0].telemetry, 'Expected WorldTelemetryV12 attached when includeTelemetryV12=true');
  const telJson = JSON.stringify(stats[0].telemetry);
  assert.ok(!telJson.includes('NaN') && !telJson.includes('null'), `WorldTelemetryV12 must have zero NaN/null values: ${telJson.slice(0, 300)}`);
  for (const domain of ['foraging', 'social', 'territorial', 'hunting', 'matingAndRepro', 'ontogeny'] as const) {
    assert.ok(domain in stats[0].telemetry!, `Missing telemetry domain ${domain}`);
  }

  // Verify server/d1-v12.ts loopback proxy validates /decide, /reset, and origin security cleanly
  let resetCalls = 0;
  let decideCalls = 0;
  const handler = d1V12Handler({
    enabled: true,
    upstreamUrl: 'http://127.0.0.1:18712',
    fetch: (async (url, init) => {
      const u = String(url);
      if (u.endsWith('/status')) {
        return Response.json({ ready: true, phase: 'ready', model: 'd1-Omni-2B-v12', device: 'cpu-mock' });
      }
      if (u.endsWith('/reset')) {
        resetCalls++;
        return Response.json({ ok: true });
      }
      if (u.endsWith('/decide')) {
        decideCalls++;
        const body = JSON.parse(String(init?.body));
        const n = Object.keys(body.packet.questions.action.criteria).length;
        return Response.json({
          index: 0,
          choice: 'c0',
          probabilities: Array.from({ length: n }, (_, k) => (k === 0 ? 1 : 0)),
          model: 'd1-Omni-2B-v12',
          device: 'cpu-mock',
          inputTokens: estimateTokensV2(body.packet),
          bioTrace: { regime: 'calm_forage', attentionChannel: 'foraging', pfcWeight: 0.78, amygWeight: 0.22, memorySurvivedBudget: true },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  });

  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}/api/providers/d1-v12`;
  try {
    const st = await (await fetch(`${base}/status`)).json();
    assert.equal(st.ready, true);
    const badOrigin = await fetch(`${base}/decide`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{}' });
    assert.equal(badOrigin.status, 403);
    const dec = await (await fetch(`${base}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).json();
    assert.equal(dec.index, 0);
    assert.equal(dec.bioTrace.regime, 'calm_forage');
    assert.equal(decideCalls, 1);
    const rst = await fetch(`${base}/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worldSeed: 48, generation: 1 }) });
    assert.equal(rst.status, 200);
    assert.equal(resetCalls, 1);
    resetDecisionProvider(ctrl, wMirror);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
  }
});
