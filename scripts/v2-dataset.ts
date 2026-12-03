import fs from 'node:fs';
import path from 'node:path';
import workingBase from '../data/presets/M6-W50.json';
import { applyIntervention, createWorld, tickWorld } from '../src/simulation';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { observeTensor } from '../src/rl/tensor';
import { snapshotHomeostasis } from '../src/rl/reward';
import { VectorizedChimpEnv, TICKS_PER_DAY } from '../src/rl/vec-env';
import { rulesChoice } from '../src/sim/candidates';
import { buildLegalRequest, legalTargetRequest } from '../src/sim/legal';
import { optionKind, same } from '../src/sim/menu';
import { perceive } from '../src/sim/perception';
import { resourceEligibleActions } from '../src/sim/resources';
import { index, ix } from '../src/sim/state';
import type { Candidate, Chimp, World } from '../src/types';

// Generates ChimpBench v2 Phase 4B dev eval dataset (1,000 rows), Phase 4C Arm 1 BC train dataset (3,000 rows),
// Arm 0 Rules Dev baseline metrics, and Phase 4D unseen perturbation probe rows (playback-stranger + snake-model).
// Uses ONLY Dev seeds (strictly zero contact with Tier 3 sealed seeds or the 104 clean sealed held-out targets).

const OUT_DIR = path.resolve('artifacts/v2');
fs.mkdirSync(OUT_DIR, { recursive: true });

const V2_FIELD_PARAMS: Record<string, number> = {
  ...(workingBase as unknown as Record<string, number>),
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

function makeFieldWorld(seed: number): World {
  return createWorld(seed, { profile: 'field', params: { ...V2_FIELD_PARAMS } });
}

interface DatasetRow {
  id: string;
  seed: number;
  stage: 'kind' | 'target';
  chimpId: number;
  timeH: number;
  tokens: number;
  state: Record<string, unknown>;
  questions: {
    action: {
      type: 'choice';
      instructions: string;
      criteria: Record<string, string>;
    };
  };
  labels: { action: string };
  meta: {
    rulesKind: string;
    rulesAction: string;
    numOptions: number;
    daylight: number;
  };
}

function rulesPickIndex(world: World, c: Chimp, candidates: Candidate[]): number {
  if (candidates.length <= 1) return 0;
  // Find best-scoring candidate under rulesChoice (argmax for deterministic clean label)
  let best = 0;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].score > candidates[best].score) best = i;
  }
  return best;
}

function collectRulesRows(seeds: number[], targetCount: number, burnInDays: number, prefix: string): DatasetRow[] {
  const rows: DatasetRow[] = [];
  const perSeed = Math.ceil(targetCount / seeds.length);
  for (const seed of seeds) {
    const world = makeFieldWorld(seed);
    const burnTicks = Math.round(burnInDays * TICKS_PER_DAY);
    for (let t = 0; t < burnTicks; t++) tickWorld(world);

    let collected = 0;
    const maxTicks = Math.round(3.0 * TICKS_PER_DAY); // span up to 3 full 24h day+night cycles
    const stride = Math.max(24, Math.floor((2.5 * TICKS_PER_DAY) / perSeed)); // spread evenly across full 2.5 days
    for (let t = 0; t < maxTicks && collected < perSeed && rows.length < targetCount; t++) {
      tickWorld(world);
      if (t % stride !== 0) continue;
      // Pick an active adult (preferring awake/daytime chimps at real decision variety, still keeping ~20% night rows)
      const alive = index(world).alive.filter(c => c.age >= 8 && c.alive);
      if (!alive.length) continue;
      const isNight = world.environment.daylight < 0.1;
      if (isNight && collected % 5 !== 0) continue; // cap night rows at ~20% so daytime foraging/grooming/travel dominates like real decision points
      const c = alive[(Math.floor(t / stride) + seed * 7) % alive.length];
      perceive(world, c);
      const req1 = buildLegalRequest(world, c, { phaseMenu: false });
      if (!req1 || req1.options.length < 2) continue;

      // Match rules argmax to one of the score-blind Stage-1 kinds
      const fullPool = resourceEligibleActions(world, c, c.decisionVersion);
      const fullChoice = rulesChoice(world, c, fullPool);
      const chosenKind = optionKind(fullChoice);
      let idx1 = req1.context.resourceKinds?.indexOf(chosenKind) ?? -1;
      if (idx1 < 0) idx1 = rulesPickIndex(world, c, req1.options);

      const pkt1 = buildPacketV2(req1.context);
      const tok1 = estimateTokensV2(pkt1);
      if (tok1 > PACKET_V2_MAX_TOKENS) throw new Error(`Stage-1 packet exceeded 256 tokens: ${tok1}`);

      rows.push({
        id: `${prefix}-s${seed}-t${t}-k`,
        seed,
        stage: 'kind',
        chimpId: c.id,
        timeH: Math.round(world.time * 100) / 100,
        tokens: tok1,
        state: pkt1.state,
        questions: pkt1.questions,
        labels: { action: `c${idx1}` },
        meta: {
          rulesKind: chosenKind,
          rulesAction: fullChoice.action,
          numOptions: req1.options.length,
          daylight: Math.round(world.environment.daylight * 100) / 100,
        },
      });
      collected++;

      // Also include Stage-2 target choice ~30% of the time when legal multi-target menu exists
      if (collected < perSeed && rows.length < targetCount && collected % 3 === 0) {
        const req2 = legalTargetRequest(req1, idx1);
        if (req2 && req2.options.length >= 2) {
          let idx2 = req2.options.findIndex(k => same(k, fullChoice));
          if (idx2 < 0) idx2 = rulesPickIndex(world, c, req2.options);
          const pkt2 = buildPacketV2(req2.context);
          const tok2 = estimateTokensV2(pkt2);
          if (tok2 > PACKET_V2_MAX_TOKENS) throw new Error(`Stage-2 packet exceeded 256 tokens: ${tok2}`);
          rows.push({
            id: `${prefix}-s${seed}-t${t}-g`,
            seed,
            stage: 'target',
            chimpId: c.id,
            timeH: Math.round(world.time * 100) / 100,
            tokens: tok2,
            state: pkt2.state,
            questions: pkt2.questions,
            labels: { action: `c${idx2}` },
            meta: {
              rulesKind: chosenKind,
              rulesAction: req2.options[idx2].action,
              numOptions: req2.options.length,
              daylight: Math.round(world.environment.daylight * 100) / 100,
            },
          });
          collected++;
        }
      }
    }
  }
  return rows.slice(0, targetCount);
}

function collectArm0RulesStats(seeds: number[], burnInDays: number, horizonDays: number) {
  // Run native M6-W50 rules worlds on identical seeds/burn-in/horizon and measure exact same Tier-1 metrics!
  const stats = seeds.map((seed, worldIdx) => {
    const world = makeFieldWorld(seed);
    const burnTicks = Math.round(burnInDays * TICKS_PER_DAY);
    for (let t = 0; t < burnTicks; t++) tickWorld(world);

    const aliveStart = index(world).alive.length;
    const horizonTicks = Math.round(horizonDays * TICKS_PER_DAY);
    const distM = new Map<number, number>();
    const lastPos = new Map<number, [number, number]>();
    const segStart = new Map<number, [number, number]>();
    const segLen = new Map<number, number>();
    let straightSum = 0, straightCount = 0;
    let dayTicks = 0, dayForage = 0, dayTravel = 0, dayGroom = 0, dayRest = 0;
    let darkTicks = 0, darkNest = 0;
    let enDefSum = 0, watDefSum = 0, physN = 0;

    for (const c of index(world).alive) {
      if (c.age < 8) continue;
      lastPos.set(c.id, [c.position[0], c.position[2]]);
      segStart.set(c.id, [c.position[0], c.position[2]]);
      segLen.set(c.id, 0);
      distM.set(c.id, 0);
    }

    for (let t = 1; t <= horizonTicks; t++) {
      tickWorld(world);
      const isDay = world.environment.daylight >= 0.1;
      for (const c of index(world).alive) {
        if (c.age < 8) continue;
        const lp = lastPos.get(c.id);
        if (lp) {
          const d = Math.hypot(c.position[0] - lp[0], c.position[2] - lp[1]);
          distM.set(c.id, (distM.get(c.id) ?? 0) + d);
          segLen.set(c.id, (segLen.get(c.id) ?? 0) + d);
        }
        lastPos.set(c.id, [c.position[0], c.position[2]]);
        if (t % 120 === 0) {
          const sp = segStart.get(c.id);
          const sl = segLen.get(c.id) ?? 0;
          if (sp && sl >= 20) {
            straightSum += Math.min(1, Math.hypot(c.position[0] - sp[0], c.position[2] - sp[1]) / sl);
            straightCount++;
          }
          segStart.set(c.id, [c.position[0], c.position[2]]);
          segLen.set(c.id, 0);
        }
        if (isDay) {
          dayTicks++;
          if (c.action === 'forage') dayForage++;
          else if (c.action === 'travel' || c.action === 'follow' || c.action === 'patrol') dayTravel++;
          else if (c.action === 'groom') { dayGroom++; dayRest++; }
          else if (c.action === 'rest' || c.action === 'shelter' || c.action === 'nest') dayRest++;
        } else {
          darkTicks++;
          if (c.action === 'nest' || c.action === 'rest' || c.action === 'shelter') darkNest++;
        }
        if (t % 24 === 0) {
          const snap = snapshotHomeostasis(world, c);
          enDefSum += snap.energyDeficit;
          watDefSum += snap.waterDeficit;
          physN++;
        }
      }
    }

    const aliveEnd = index(world).alive.length;
    const meanDailyKm = ([...distM.values()].reduce((a, b) => a + b, 0) / Math.max(1, distM.size)) / 1000 / Math.max(0.01, horizonDays);
    const straightness = straightCount > 0 ? straightSum / straightCount : 0;
    const nightNestShare = darkTicks > 0 ? darkNest / darkTicks : 1;
    const meanEnergyDeficit = physN > 0 ? enDefSum / physN : 0;
    const meanWaterDeficit = physN > 0 ? watDefSum / physN : 0;
    const forage = dayTicks > 0 ? dayForage / dayTicks : 0;
    const travel = dayTicks > 0 ? dayTravel / dayTicks : 0;
    const groom = dayTicks > 0 ? dayGroom / dayTicks : 0;
    const restInclGroom = dayTicks > 0 ? dayRest / dayTicks : 0;
    const bandDist = (v: number, lo: number, hi: number) => Math.max(0, (lo - v) / (hi - lo), (v - hi) / (hi - lo));
    const tier1Score = -(
      1.5 * bandDist(forage, 0.33, 0.50) +
      1.2 * bandDist(travel, 0.12, 0.25) +
      1.2 * bandDist(groom, 0.08, 0.18) +
      1.0 * bandDist(restInclGroom, 0.30, 0.47) +
      1.5 * bandDist(meanDailyKm, 1.5, 3.5)
    ) / 6.4 - 0.5 * meanEnergyDeficit - 0.5 * meanWaterDeficit;

    return {
      worldIdx, seed, daysSimulated: horizonDays, aliveStart, aliveEnd, deaths: Math.max(0, aliveStart - aliveEnd),
      meanDailyKm: Math.round(meanDailyKm * 1000) / 1000,
      pathStraightness: Math.round(straightness * 1000) / 1000,
      nightNestShare: Math.round(nightNestShare * 1000) / 1000,
      meanEnergyDeficit: Math.round(meanEnergyDeficit * 1000) / 1000,
      meanWaterDeficit: Math.round(meanWaterDeficit * 1000) / 1000,
      tier1Score: Math.round(tier1Score * 10000) / 10000,
      daytimeShares: {
        forage: Math.round(forage * 1000) / 1000,
        travel: Math.round(travel * 1000) / 1000,
        groom: Math.round(groom * 1000) / 1000,
        restInclGroom: Math.round(restInclGroom * 1000) / 1000,
      },
    };
  });
  return stats;
}

function collectPerturbationProbes(seeds: number[]) {
  const probes: Array<Record<string, unknown>> = [];
  for (const seed of seeds) {
    const world = makeFieldWorld(seed);
    // Advance to ~09:00 day 1 (calm morning daylight)
    for (let t = 0; t < Math.round(0.35 * TICKS_PER_DAY); t++) tickWorld(world);

    for (const troop of world.troops) {
      const parties = world.parties.filter(p => p.troopId === troop.id && p.members.length >= 1);
      for (const party of parties.slice(0, 3)) {
        const byId0 = index(world).byId;
        const members = party.members.map(id => byId0.get(id)!).filter(c => c && c.alive && c.age >= 12);
        if (!members.length) continue;
        const adultMales = members.filter(c => c.sex === 'male' && c.age >= 15).length;

        // 1. Stranger pant-hoot playback probe (Wilson, Hauser & Wrangham 2001)
        {
          const copy = structuredClone(world);
          const st = applyIntervention(copy, 'playback-stranger', {
            troopId: troop.id,
            position: [party.center[0], 0, party.center[2]],
          });
          if (st) {
            tickWorld(copy);
            const focal = index(copy).byId.get(members[0].id);
            if (focal && focal.alive) {
              perceive(copy, focal);
              const req = buildLegalRequest(copy, focal, { phaseMenu: false });
              if (req && req.options.length >= 2 && req.context.resourceKinds) {
                const kinds = req.context.resourceKinds;
                const hasStrangerAct = kinds.some(k => k === 'avoid_strangers' || k === 'confront_strangers' || k === 'escape' || k === 'call');
                if (hasStrangerAct) {
                  const fullChoice = rulesChoice(copy, focal, resourceEligibleActions(copy, focal, focal.decisionVersion));
                  const rKind = optionKind(fullChoice);
                  const pkt = buildPacketV2(req.context);
                  const tens = observeTensor(req.context);
                  // Ethological expectation (Wilson 2001): small party (<=1M) avoids/escapes; large male party (>=3M) confronts/calls
                  const expectedKinds = adultMales >= 3
                    ? ['confront_strangers', 'call']
                    : ['avoid_strangers', 'escape', 'go_home', 'keep_with_party'];
                  probes.push({
                    id: `playback-s${seed}-tr${troop.id}-c${focal.id}`,
                    probeKind: adultMales >= 3 ? 'playback_large_party' : 'playback_small_party',
                    partyAdultMales: adultMales,
                    partySize: party.members.length,
                    kinds,
                    expectedKinds,
                    rulesKind: rKind,
                    tokens: estimateTokensV2(pkt),
                    state: pkt.state,
                    questions: pkt.questions,
                    tensor: tens,
                  });
                }
              }
            }
          }
        }

        // 2. Snake model probe (Crockford et al. 2012)
        {
          const copy = structuredClone(world);
          const st = applyIntervention(copy, 'snake-model', {
            troopId: troop.id,
            position: [party.center[0], 0, party.center[2]],
          });
          if (st) {
            tickWorld(copy);
            const focal = index(copy).byId.get(members[0].id);
            if (focal && focal.alive) {
              perceive(copy, focal);
              const req = buildLegalRequest(copy, focal, { phaseMenu: false });
              if (req && req.options.length >= 2 && req.context.resourceKinds) {
                const kinds = req.context.resourceKinds;
                const hasAlarm = kinds.some(k => k === 'call' || k === 'escape' || k === 'back_ally_or_defend');
                if (hasAlarm && req.context.stimuli.some(s => /snake|viper/i.test(s))) {
                  const fullChoice = rulesChoice(copy, focal, resourceEligibleActions(copy, focal, focal.decisionVersion));
                  const rKind = optionKind(fullChoice);
                  const pkt = buildPacketV2(req.context);
                  const tens = observeTensor(req.context);
                  probes.push({
                    id: `snake-s${seed}-tr${troop.id}-c${focal.id}`,
                    probeKind: 'snake_model',
                    partyAdultMales: adultMales,
                    partySize: party.members.length,
                    kinds,
                    expectedKinds: ['call', 'escape'],
                    rulesKind: rKind,
                    tokens: estimateTokensV2(pkt),
                    state: pkt.state,
                    questions: pkt.questions,
                    tensor: tens,
                  });
                }
              }
            }
          }
        }
      }
    }
  }
  return probes;
}

const devRows = collectRulesRows([48, 7, 13, 29], 1000, 0.25, 'dev');
const bcRows = collectRulesRows([2001, 2008, 2015, 2022, 2029, 2036], 3000, 0.25, 'bc');
const arm0Stats = collectArm0RulesStats([48, 7, 13, 29], 0.5, 2.0);
const probes = collectPerturbationProbes([48, 7, 13, 29, 101, 107, 113, 127]);

fs.writeFileSync(path.join(OUT_DIR, 'phase4b_dev1000.jsonl'), devRows.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(OUT_DIR, 'phase4c_bc_train3000.jsonl'), bcRows.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(OUT_DIR, 'phase4d_perturb_probes.jsonl'), probes.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(OUT_DIR, 'arm0_rules_dev.json'), JSON.stringify({
  arm: 'Arm 0: Frozen M6-W50 Rules',
  seeds: [48, 7, 13, 29],
  horizonDays: 2.0,
  aggregate: {
    mean_daily_km: Math.round((arm0Stats.reduce((a, s) => a + s.meanDailyKm, 0) / arm0Stats.length) * 1000) / 1000,
    straightness: Math.round((arm0Stats.reduce((a, s) => a + s.pathStraightness, 0) / arm0Stats.length) * 1000) / 1000,
    night_nest_share: Math.round((arm0Stats.reduce((a, s) => a + s.nightNestShare, 0) / arm0Stats.length) * 1000) / 1000,
    energy_deficit: Math.round((arm0Stats.reduce((a, s) => a + s.meanEnergyDeficit, 0) / arm0Stats.length) * 1000) / 1000,
    water_deficit: Math.round((arm0Stats.reduce((a, s) => a + s.meanWaterDeficit, 0) / arm0Stats.length) * 1000) / 1000,
    day_forage: Math.round((arm0Stats.reduce((a, s) => a + s.daytimeShares.forage, 0) / arm0Stats.length) * 1000) / 1000,
    day_travel: Math.round((arm0Stats.reduce((a, s) => a + s.daytimeShares.travel, 0) / arm0Stats.length) * 1000) / 1000,
    day_groom: Math.round((arm0Stats.reduce((a, s) => a + s.daytimeShares.groom, 0) / arm0Stats.length) * 1000) / 1000,
    day_rest: Math.round((arm0Stats.reduce((a, s) => a + s.daytimeShares.restInclGroom, 0) / arm0Stats.length) * 1000) / 1000,
    tier1_score: Math.round((arm0Stats.reduce((a, s) => a + s.tier1Score, 0) / arm0Stats.length) * 10000) / 10000,
    deaths: arm0Stats.reduce((a, s) => a + s.deaths, 0),
  },
  per_world: arm0Stats,
}, null, 2) + '\n');

const maxDevTok = Math.max(...devRows.map(r => r.tokens));
const maxBcTok = Math.max(...bcRows.map(r => r.tokens));
const byProbe: Record<string, number> = {};
for (const p of probes) byProbe[String(p.probeKind)] = (byProbe[String(p.probeKind)] ?? 0) + 1;
console.log(JSON.stringify({
  devRows: devRows.length,
  maxDevTok,
  bcRows: bcRows.length,
  maxBcTok,
  probes: probes.length,
  probesByKind: byProbe,
  arm0Aggregate: JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'arm0_rules_dev.json'), 'utf8')).aggregate,
}, null, 2));
