import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import workingBase from '../data/presets/M6-W50.json';
import { frozen, protocolHash } from '../scripts/lib/protocol-hash';
import { buildPacketV2, enforcePacketTokenBudget, estimateTokensV2, PACKET_V2_MAX_TOKENS, type EndorDecisionPacket } from '../src/kernel/packet-v2';
import { buildBioMeta, extractLocalThirdPartyEvents } from '../src/rl/bio-meta';
import { DEFAULT_THREAT_SEEDS } from '../src/rl/closed-loop-threats';
import { snapshotHomeostasis } from '../src/rl/reward';
import { VectorizedChimpEnv } from '../src/rl/vec-env';
import { applyIntervention, createWorld, tickWorld } from '../src/simulation';
import { buildLegalRequest, legalTargetRequest } from '../src/sim/legal';
import { index, ix, TICK_HOURS } from '../src/sim/state';

const V2_SWITCHES = {
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

test('v11 protocol freeze invariant: protocolHash() equals frozen().hash (215ed6ab282a57de)', () => {
  const cur = protocolHash();
  const fz = frozen();
  assert.equal(cur, fz.hash);
  assert.equal(cur, '215ed6ab282a57de');
});

test('v11 Phase 1.3 + 2.6: single-chimp-per-world dispatch achieves 0.00% fallbacks, 0.00% waiting-rest, minAge=0, and boutIntegral', () => {
  const env = new VectorizedChimpEnv({
    seeds: [48, 7, 13, 29],
    burnInDays: 0,
    horizonDays: 0.25,
    minAge: 0,
    flatMenu: false,
    includeTensor: false,
    includePacket: true,
    includeBioMeta: true,
  });

  let sawBoutIntegral = false;
  let sawYoungChimp = false;
  let sawStage2 = false;
  let maxBatchPerWorld = 0;

  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) break;
    const perWorld = new Map<number, number>();
    for (const item of batch) {
      perWorld.set(item.worldIdx, (perWorld.get(item.worldIdx) ?? 0) + 1);
      assert.ok(item.packet, 'packet present');
      const tok = estimateTokensV2(item.packet);
      assert.ok(tok <= PACKET_V2_MAX_TOKENS, `packet <= 256 tokens (got ${tok})`);
      if (item.stage === 'target') sawStage2 = true;
      if (item.bioMeta) {
        if (item.bioMeta.age < 8) sawYoungChimp = true;
        if (item.bioMeta.boutIntegral && item.bioMeta.boutIntegral.dtH > 0) sawBoutIntegral = true;
      }
    }
    for (const cnt of perWorld.values()) {
      if (cnt > maxBatchPerWorld) maxBatchPerWorld = cnt;
    }
    env.applyActions(batch.map(it => ({ reqId: it.reqId, index: it.reqId % it.numOptions })));
  }

  const term = env.collectTerminalRewards();
  const stats = env.getStats();

  assert.equal(maxBatchPerWorld, 1, 'at most 1 pending decision per world per collectBatch()');
  assert.equal(sawStage2, true, 'two-stage target menu exercised');
  assert.equal(sawYoungChimp, true, 'minAge=0 includes infants/juveniles (< 8y)');
  assert.equal(sawBoutIntegral, true, 'per-tick boutIntegral populated for semi-MDP critic');
  assert.ok(term.some(t => t.boutIntegral && t.boutIntegral.dtH > 0), 'terminal boutIntegral populated');

  for (const s of stats) {
    assert.equal(s.fallbacks, 0, `0.00% fallbacks on seed ${s.seed} (got ${s.fallbacks}/${s.decisions})`);
    assert.equal(s.waitingRestShare, 0, `0.00% waiting-rest tick inflation on seed ${s.seed} (got ${s.waitingRestShare})`);
    assert.equal(s.deaths, 0, `0 deaths on seed ${s.seed} under minAge=0, burnInDays=0`);
    assert.equal(Array.isArray(s.deathDetails), true);
    assert.ok(Number.isFinite(s.fruitShare), 'fruitShare fitted diagnostic finite');
    assert.ok(Number.isFinite(s.meanPartySize) && s.meanPartySize >= 1, 'meanPartySize fitted diagnostic finite');
    assert.ok(s.daytimeShares.restOnly <= s.daytimeShares.restInclGroom + 1e-6, 'restOnly excludes grooming double-count');
  }
});

test('v11 Phase 2.5: flatMenu=false restores >500m median go_to_food distance and preserves flee alongside alarm on <6m snakes', () => {
  const world = createWorld(101, {
    profile: 'field',
    params: { ...workingBase, ...V2_SWITCHES },
  });
  for (let t = 0; t < Math.round(0.5 * 5760); t++) tickWorld(world);

  const flatDists: number[] = [];
  const twoStageDists: number[] = [];
  for (const c of world.chimps) {
    if (!c.alive || c.age < 8) continue;
    const reqFlat = buildLegalRequest(world, c, { phaseMenu: false, flat: true });
    for (const o of reqFlat.options) {
      if (o.action === 'travel' && o.about?.form === 'tree') {
        const d = o.about?.distM ?? o.value?.distM;
        if (d !== undefined) flatDists.push(d);
      }
    }
    const req2 = buildLegalRequest(world, c, { phaseMenu: false, flat: false });
    const gfIdx = req2.context.resourceKinds?.indexOf('go_to_food') ?? -1;
    if (gfIdx >= 0) {
      const stage2 = legalTargetRequest(req2, gfIdx);
      const opts = stage2 ? stage2.options : [req2.options[gfIdx]];
      for (const o of opts) {
        const d = o.about?.distM ?? o.value?.distM;
        if (d !== undefined) twoStageDists.push(d);
      }
    }
  }
  flatDists.sort((a, b) => a - b);
  twoStageDists.sort((a, b) => a - b);
  const medFlat = flatDists[Math.floor(flatDists.length / 2)] ?? 0;
  const medTwo = twoStageDists[Math.floor(twoStageDists.length / 2)] ?? 0;
  assert.ok(medTwo > 500, `two-stage go_to_food median distance > 500m (got ${medTwo}m vs flat ${medFlat}m)`);
  assert.ok(medTwo > medFlat, `two-stage median (${medTwo}m) exceeds truncated flatMenu (${medFlat}m)`);

  // Verify <6m snake encounter: flatMenu=true strips flee when alarm is legal, while flatMenu=false preserves BOTH alarm and flee
  const wSnake = createWorld(48, { profile: 'field', params: { ...workingBase, ...V2_SWITCHES } });
  for (let t = 0; t < Math.round(0.35 * 5760); t++) tickWorld(wSnake);
  const byId = index(wSnake).byId;
  const bigParty = [...wSnake.parties].sort((a, b) => b.members.length - a.members.length)[0];
  const subject = bigParty.members.map(id => byId.get(id)!).find(c => c && c.alive && c.age >= 12);
  assert.ok(subject, 'found adult/adolescent party member');
  wSnake.modelPolicy = { ...wSnake.modelPolicy, mode: 'lockstep' };
  for (const c of wSnake.chimps) if (c.alive) c.controller = 'model';
  const st = applyIntervention(wSnake, 'snake-model', {
    troopId: subject.troopId,
    position: [subject.position[0] + 3.0, 0, subject.position[2]],
  });
  assert.ok(st, 'snake stimulus placed 3m from subject');
  tickWorld(wSnake);
  const dNow = Math.hypot(subject.position[0] - st.position[0], subject.position[2] - st.position[2]);
  assert.ok(dNow < 6.0, `subject stays within <6m snakeFleeM radius (${dNow.toFixed(2)}m)`);
  const reqFlatSnake = buildLegalRequest(wSnake, subject, { phaseMenu: false, flat: true });
  const flatEscActs = new Set(reqFlatSnake.options.filter(o => o.action === 'alarm' || o.action === 'flee').map(o => o.action));
  assert.equal(flatEscActs.has('flee'), false, `flatMenu=true drops flee when alarm is legal (got ${[...flatEscActs]})`);

  const req2Snake = buildLegalRequest(wSnake, subject, { phaseMenu: false, flat: false });
  const escIdx = req2Snake.context.resourceKinds?.indexOf('escape') ?? -1;
  assert.ok(escIdx >= 0, 'two-stage offers escape kind on <6m snake');
  const stage2Snake = legalTargetRequest(req2Snake, escIdx);
  assert.ok(stage2Snake, 'two-stage opens escape target menu with both alarm and flee');
  const twoStageEscActs = new Set(stage2Snake.options.map(o => o.action));
  assert.equal(twoStageEscActs.has('alarm'), true, 'two-stage preserves alarm');
  assert.equal(twoStageEscActs.has('flee'), true, 'two-stage preserves flee alongside alarm');
});

test('v11 Phase 2.5 + 3.8: packet-v2 exposes hindFill/awakeH/clock & kcalH/share/company <= 256 tokens; bio-meta exports local x.seen third-party tuples', () => {
  const world = createWorld(48, { profile: 'field', params: { ...workingBase, ...V2_SWITCHES } });
  for (let t = 0; t < 2400; t++) tickWorld(world);

  let sawBodyNew = 0;
  let sawOptNew = 0;
  let sawThirdParty = 0;

  for (const c of world.chimps) {
    if (!c.alive || c.age < 8) continue;
    const req = buildLegalRequest(world, c, { phaseMenu: false, flat: false });
    const pkt1 = buildPacketV2(req.context);
    assert.ok(estimateTokensV2(pkt1) <= PACKET_V2_MAX_TOKENS);
    const bodyStr = String(pkt1.state.body ?? '');
    if (bodyStr.includes('hind ') && bodyStr.includes('awk ') && bodyStr.includes('clk ')) sawBodyNew++;

    const gfIdx = req.context.resourceKinds?.indexOf('go_to_food') ?? -1;
    if (gfIdx >= 0) {
      const stage2 = legalTargetRequest(req, gfIdx);
      if (stage2) {
        const pkt2 = buildPacketV2(stage2.context);
        assert.ok(estimateTokensV2(pkt2) <= PACKET_V2_MAX_TOKENS);
        const critVals = Object.values(pkt2.questions.action.criteria).join(' | ');
        if (critVals.includes('kcal/h') || critVals.includes('k/h')) sawOptNew++;

        // Stress-test enforcePacketTokenBudget after bloated injection
        pkt2.state.graph_mem = 'known:Ficus#10042(+5,200m), Mimusops#10088(+3,450m); ripe:Ficus mucuso(92%); hazard:viper(2h ago)';
        for (const k of Object.keys(pkt2.questions.action.criteria)) {
          pkt2.questions.action.criteria[k] += ' [mem: +3m 88%; sp:85%]';
        }
        enforcePacketTokenBudget(pkt2, PACKET_V2_MAX_TOKENS);
        assert.ok(estimateTokensV2(pkt2) <= PACKET_V2_MAX_TOKENS, 'post-injection budget strictly <= 256');
        assert.equal(Object.keys(pkt2.questions.action.criteria).length, stage2.options.length, 'no options dropped');
      }
    }

    const snap = snapshotHomeostasis(world, c);
    const meta = buildBioMeta(world, c, req.context, req.options, snap);
    assert.ok(meta.sex === 'male' || meta.sex === 'female');
    assert.ok(typeof meta.lactating === 'boolean');
    assert.ok(typeof meta.swelling === 'number');
    assert.ok(typeof meta.fruitNearby === 'number');
    assert.ok(typeof meta.currentAction === 'string');

    // Verify strictly local x.seen boundary on thirdPartyEvents
    const seenSet = new Set(ix(c).seen);
    const tp = extractLocalThirdPartyEvents(world, c);
    for (const ev of tp) {
      assert.ok(seenSet.has(ev.actorId), `third-party actor ${ev.actorId} must be in focal x.seen`);
      assert.ok(seenSet.has(ev.targetId), `third-party target ${ev.targetId} must be in focal x.seen`);
      assert.notEqual(ev.actorId, c.id);
      assert.notEqual(ev.targetId, c.id);
      sawThirdParty++;
    }
  }

  assert.ok(sawBodyNew >= 5, `saw hind/awk/clk in packet body (${sawBodyNew})`);
  assert.ok(sawOptNew >= 1, `saw kcalH rate in Stage-2 food options (${sawOptNew})`);
  // Also explicitly construct a visible third-party grooming interaction between two seen peers to verify extraction
  const focal = world.chimps.find(c => c.alive && ix(c).seen.length >= 2);
  assert.ok(focal, 'found focal chimp with >= 2 seen peers');
  const [pA, pB] = ix(focal).seen;
  const chA = index(world).byId.get(pA)!;
  const origAct = chA.action;
  const origTgt = chA.targetId;
  chA.action = 'groom';
  chA.targetId = pB;
  const tpCheck = extractLocalThirdPartyEvents(world, focal);
  chA.action = origAct;
  chA.targetId = origTgt;
  assert.ok(
    tpCheck.some(e => e.actorId === pA && e.targetId === pB && e.relType === 'GROOMED'),
    `extracted local visible GROOMED tuple (${pA} -> ${pB}) (also saw ${sawThirdParty} natural tuples)`,
  );

  // Verify coalition interaction semantics: participants = [actor, ally, victim] -> SUPPORTED(actor->ally) & CHARGED(actor->victim),
  // NEVER inverted SUPPORTED(actor->victim), and works even when focal itself is the victim!
  const prevLen = world.interactions.length;
  world.interactions.push({
    id: 999999,
    kind: 'coalition',
    actorId: pA,
    targetId: focal.id,
    participants: [pA, pB, focal.id],
    start: world.time - 0.01,
    end: null,
    intensity: 0.9,
  });
  const tpCoal = extractLocalThirdPartyEvents(world, focal);
  world.interactions.length = prevLen;
  assert.ok(
    tpCoal.some(e => e.actorId === pA && e.targetId === pB && e.relType === 'SUPPORTED'),
    'coalition interaction emits SUPPORTED(actor -> ally = participants[1]) even when focal is victim',
  );
  assert.equal(
    tpCoal.some(e => e.targetId === focal.id && e.relType === 'SUPPORTED'),
    false,
    'coalition interaction must NEVER emit SUPPORTED toward victim',
  );
});

test('v11 Phase 2.7: closed-loop-threats expands playback_large_party >= 20 episodes, scores spatial evasion honestly, and has 0 fallbacks', async () => {
  // 1. Verify DEFAULT_THREAT_SEEDS has zero overlap with retired [101, 107, 113] or new sealed v11 seeds
  const retired = new Set([101, 107, 113]);
  const sealedV11 = new Set([211, 223, 227, 229, 233, 239, 241, 251, 257, 263]);
  for (const s of DEFAULT_THREAT_SEEDS) {
    assert.equal(retired.has(s), false, `DEFAULT_THREAT_SEEDS must not contain retired seed ${s}`);
    assert.equal(sealedV11.has(s), false, `DEFAULT_THREAT_SEEDS must not overlap sealed v11 seed ${s}`);
  }

  // 2. Rules-only over DEFAULT_THREAT_SEEDS verifies playback_large_party >= 20 episodes + honest metrics schema
  const runWorker = async (
    config: Record<string, unknown>,
    choose?: (item: Record<string, unknown>) => number,
  ): Promise<Record<string, unknown>> => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/rl/closed-loop-threats.ts'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const rpc = async (payload: unknown) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      const next = await lines.next();
      assert.ok(!next.done, 'threats worker responded');
      return JSON.parse(next.value) as Record<string, unknown>;
    };
    try {
      let resp = await rpc({ cmd: 'init', config });
      assert.equal(resp.ok, true, `init ok: ${String(resp.error ?? '')}`);
      while (!resp.done) {
        const batch = (resp.batch as Array<Record<string, unknown>>) ?? [];
        const actions = batch.map(it => ({ reqId: Number(it.reqId), index: choose ? choose(it) : 0 }));
        resp = await rpc({ cmd: 'step', actions });
        assert.equal(resp.ok, true);
      }
      const summary = resp.summary as Record<string, unknown>;
      await rpc({ cmd: 'close' });
      return summary;
    } finally {
      child.kill();
    }
  };

  const rulesSummary = await runWorker({
    seeds: DEFAULT_THREAT_SEEDS,
    durationTicks: 60,
    rulesOnly: true,
    includePacket: false,
  });
  const byKind = rulesSummary.by_kind as Record<string, { episodes: number; subjects: number; metrics: Record<string, number> }>;
  assert.ok(byKind.playback_large_party.episodes >= 20, `playback_large_party episodes >= 20 (got ${byKind.playback_large_party.episodes})`);
  assert.equal(byKind.snake_model.metrics.safe_response_rate, byKind.snake_model.metrics.spatial_evasion_rate);
  assert.equal(byKind.playback_large_party.metrics.confront_or_call_rate, byKind.playback_large_party.metrics.net_approach_rate);

  // 3. Stationary-alarm policy on snake_model MUST NOT score safe (spatial evasion required) and must have 0 fallbacks
  const alarmOnlySummary = await runWorker(
    {
      seeds: [48],
      durationTicks: 30,
      flatMenu: false,
      controlMinAge: 0,
      includePacket: true,
      includeBioMeta: true,
      rulesOnly: false,
    },
    (item) => {
      const bio = item.bioMeta as { options?: Array<{ idx: number; kind: string; action: string }> } | undefined;
      const opts = bio?.options ?? [];
      // Pick alarm whenever offered, otherwise rest (stationary!)
      const alarm = opts.find(o => o.action === 'alarm');
      if (alarm) return alarm.idx;
      const esc = opts.find(o => o.kind === 'escape');
      if (esc && item.stage === 'kind') return esc.idx;
      const rest = opts.find(o => o.action === 'rest');
      return rest ? rest.idx : 0;
    },
  );
  assert.equal(alarmOnlySummary.fallbacks, 0, 'closed-loop-threats has 0 fallbacks under single-chimp dispatch');
  const alarmSnake = (alarmOnlySummary.by_kind as Record<string, { metrics: Record<string, number> }>).snake_model.metrics;
  assert.equal(alarmSnake.safe_response_rate, 0, `stationary alarm spamming must score 0.0 safe_response_rate (got ${alarmSnake.safe_response_rate})`);
});

test('v11 sealed-field.ts runs two-stage minAge=0 with 0 fallbacks, 0.00% waitingRestShare, bioMeta on Stage-2, and protocolHashMatch=true', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/rl/sealed-field.ts'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const rpc = async (payload: unknown) => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    const next = await lines.next();
    assert.ok(!next.done, 'sealed-field responded');
    return JSON.parse(next.value) as Record<string, unknown>;
  };

  let sawStage2BioMeta = false;
  let sawStage1MenuMeta = false;
  const batchSizes: number[] = [];
  try {
    let resp = await rpc({
      cmd: 'init',
      config: {
        seeds: [48, 7, 13, 29],
        days: 0.04,
        burnInDays: 0,
        minAge: 0,
        flatMenu: false,
        includePacket: true,
        includeBioMeta: true,
      },
    });
    assert.equal(resp.ok, true);
    while (!resp.done) {
      const batch = (resp.batch as Array<Record<string, unknown>>) ?? [];
      batchSizes.push(batch.length);
      for (const it of batch) {
        const bm = it.bioMeta as { menuStage?: string; options?: Array<{ groupSize?: number }> } | undefined;
        if (it.stage === 'kind' && bm?.menuStage === 'kind' && bm.options?.some(o => (o.groupSize ?? 0) > 1)) {
          sawStage1MenuMeta = true;
        }
        if (it.stage === 'target' && bm?.menuStage === 'target' && typeof it.timeH === 'number') {
          sawStage2BioMeta = true;
        }
      }
      resp = await rpc({
        cmd: 'step',
        actions: batch.map(it => ({ reqId: Number(it.reqId), index: Number(it.reqId) % Number(it.numOptions) })),
      });
      assert.equal(resp.ok, true);
    }
    const card = resp.scorecard as Record<string, unknown>;
    assert.equal(card.protocolHashMatch, true);
    assert.equal(card.fallbacks, 0, `sealed-field 0 fallbacks (got ${card.fallbacks})`);
    assert.equal(card.waitingRestShare, 0, `sealed-field 0.00% waitingRestShare (got ${card.waitingRestShare})`);
    assert.equal(sawStage1MenuMeta, true, 'sealed-field Stage-1 items export menuStage=kind and groupSize');
    assert.equal(sawStage2BioMeta, true, 'sealed-field Stage-2 items include bioMeta(menuStage=target) + timeH');
    const meanBatch = batchSizes.reduce((a, b) => a + b, 0) / Math.max(1, batchSizes.length);
    const firstHalf = batchSizes.slice(0, Math.max(1, Math.floor(batchSizes.length / 2)));
    const firstHalfMean = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    assert.ok(firstHalfMean >= 3.9, `cross-world batching across 4 active worlds must stay saturated (got first-half mean=${firstHalfMean.toFixed(2)}, overall=${meanBatch.toFixed(2)})`);
    await rpc({ cmd: 'close' });
  } finally {
    child.kill();
  }
});

test('v11 Round 2 Bug 2: mid-rollout newborns promote to controller=model and deaths use deathDetails.length (no masking)', () => {
  // Fast natural birth via gestationMinDays=121 (birth occurs at ~24h on seed 48)
  const env = new VectorizedChimpEnv({
    seeds: [48],
    burnInDays: 0,
    horizonDays: 1.5,
    minAge: 0,
    flatMenu: false,
    includeTensor: false,
    includePacket: false,
    includeBioMeta: true,
    paramOverrides: { gestationMinDays: 121, gestationSpanDays: 0 },
  });

  const newbornModelIds = new Set<number>();
  let newbornDecisions = 0;
  let newbornHasBoutIntegral = false;

  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) break;
    for (const it of batch) {
      if (it.chimpId >= 50) {
        newbornModelIds.add(it.chimpId);
        newbornDecisions++;
        if (it.bioMeta?.boutIntegral && it.bioMeta.boutIntegral.dtH > 0) {
          newbornHasBoutIntegral = true;
        }
      }
    }
    env.applyActions(batch.map(it => ({ reqId: it.reqId, index: it.reqId % it.numOptions })));
  }

  const term = env.collectTerminalRewards();
  const stats = env.getStats()[0];
  assert.ok(newbornModelIds.size >= 1, `expected >= 1 mid-rollout newborn promoted to model (got ${newbornModelIds.size})`);
  assert.ok(newbornDecisions >= 5, `promoted newborn must receive model decisions (got ${newbornDecisions})`);
  assert.equal(newbornHasBoutIntegral, true, 'promoted newborn must have boutAcc/boutIntegral initialized');
  assert.ok(stats.aliveEnd > stats.aliveStart, `newborn raises aliveEnd (${stats.aliveEnd}) above aliveStart (${stats.aliveStart})`);
  assert.equal(stats.deaths, stats.deathDetails.length, 'deaths must equal deathDetails.length');
  assert.equal(stats.deaths, 0);
  // Bug 5 TS side: collectTerminalRewards exports post-bout terminal bioMeta for alive chimps
  assert.ok(term.some(t => t.alive && t.bioMeta && typeof t.bioMeta.energyDeficit === 'number'), 'collectTerminalRewards exports post-bout bioMeta');
});

test('v11 Round 2 Bugs 3, 10, 17: bio-meta preserves priorAction, deletes inverted x.coalA/x.coalB CHARGED, and blocks stale >TICK_HOURS interactions', () => {
  const env = new VectorizedChimpEnv({
    seeds: [48],
    burnInDays: 0,
    horizonDays: 0.25,
    minAge: 0,
    flatMenu: false,
    includeTensor: false,
    includePacket: false,
    includeBioMeta: true,
  });

  let totalItems = 0;
  let missingEndedAction = 0;
  let restOverwriteCount = 0;
  let nonRestCount = 0;

  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) break;
    for (const it of batch) {
      if (!it.bioMeta) continue;
      totalItems++;
      if (!it.bioMeta.endedAction) missingEndedAction++;
      if (it.bioMeta.currentAction === 'rest' && it.bioMeta.endedAction && it.bioMeta.endedAction !== 'rest') {
        restOverwriteCount++;
      }
      if (it.bioMeta.currentAction !== 'rest') nonRestCount++;
    }
    env.applyActions(batch.map(it => ({ reqId: it.reqId, index: it.reqId % it.numOptions })));
  }

  assert.ok(totalItems > 50, `observed ${totalItems} live bioMeta items`);
  assert.equal(missingEndedAction, 0, 'endedAction must be emitted unconditionally on 100% of decisions');
  assert.equal(restOverwriteCount, 0, 'currentAction must match priorAction (never overwritten by wait-rest)');
  assert.ok(nonRestCount > 10, 'real non-rest priorActions preserved');

  // Bug 10 & Bug 17 controlled checks on extractLocalThirdPartyEvents
  const world = createWorld(48, { profile: 'field', params: { ...workingBase, ...V2_SWITCHES } });
  for (let t = 0; t < 1200; t++) tickWorld(world);
  const focal = world.chimps.find(c => c.alive && ix(c).seen.length >= 2);
  assert.ok(focal, 'found focal with >= 2 seen peers');
  const [pA, pB] = ix(focal).seen;
  const x = ix(focal);

  // Bug 10: x.coalA/x.coalB (victim/aggressor polarity) MUST NOT emit inverted CHARGED(coalA -> coalB)
  const prevCoalA = x.coalA, prevCoalB = x.coalB, prevCoalAt = x.coalAt;
  const prevInter = world.interactions.slice();
  const chA = index(world).byId.get(pA)!;
  const chB = index(world).byId.get(pB)!;
  const origActA = chA.action, origActB = chB.action;
  chA.action = 'rest';
  chB.action = 'rest';
  world.interactions.length = 0;
  x.coalA = pA; // ally/victim to defend
  x.coalB = pB; // opponent/aggressor to charge
  x.coalAt = world.time;
  const coalEvs = extractLocalThirdPartyEvents(world, focal);
  assert.equal(
    coalEvs.some(e => e.actorId === pA && e.targetId === pB && e.relType === 'CHARGED'),
    false,
    'x.coalA/x.coalB must NOT emit inverted CHARGED(coalA -> coalB)',
  );

  // Bug 17: past-ended world.interactions (> TICK_HOURS ago) must NOT leak when peers later enter x.seen
  world.interactions.push({
    id: 888001,
    kind: 'charge',
    actorId: pA,
    targetId: pB,
    participants: [pA, pB],
    start: world.time - 0.12,
    end: world.time - 0.10, // 6 min ago (> TICK_HOURS)
    intensity: 0.9,
  });
  const staleEvs = extractLocalThirdPartyEvents(world, focal);
  assert.equal(
    staleEvs.some(e => e.actorId === pA && e.targetId === pB && e.relType === 'CHARGED'),
    false,
    'stale > TICK_HOURS ended interaction must NOT leak',
  );
  // Same-tick flash (world.time - end <= TICK_HOURS) IS still emitted
  world.interactions.push({
    id: 888002,
    kind: 'charge',
    actorId: pA,
    targetId: pB,
    participants: [pA, pB],
    start: world.time - TICK_HOURS,
    end: world.time,
    intensity: 0.9,
  });
  const freshEvs = extractLocalThirdPartyEvents(world, focal);
  assert.equal(
    freshEvs.some(e => e.actorId === pA && e.targetId === pB && e.relType === 'CHARGED'),
    true,
    'same-tick flash interaction (<= TICK_HOURS) is preserved',
  );

  // Restore world state cleanly
  x.coalA = prevCoalA; x.coalB = prevCoalB; x.coalAt = prevCoalAt;
  chA.action = origActA; chB.action = origActB;
  world.interactions.splice(0, world.interactions.length, ...prevInter);
});

test('v11 Round 2 Bug 13 (TS): enforcePacketTokenBudget keeps dense 10..20-option menus strictly <= 256 tokens without dropping options', () => {
  for (const nOpts of [10, 12, 16, 20]) {
    const criteria: Record<string, string> = {};
    for (let i = 0; i < nOpts; i++) {
      criteria[`c${i}`] = `Go to the Ficus mucuso, ${100 + i * 75} m east (${410 - i * 10}kcal/h, 80%r) [mem: +3m 90%; sp:88%]`;
    }
    const pkt: EndorDecisionPacket = {
      version: 'chimp-v2',
      state: {
        me: 'Koruza, adult female, r9/14, tense, w/infant, lact',
        body: 'res +1%, gut 45%, hind 35%, wat -0.4%, slp 28%, awk 9.4h, clk 0.5+, lonely 42%, str 24%',
        now: 'day 10:15, heavy rain, 25C, party 12(4M), fruit high, border',
        act: 'Go to food',
        doing: 'finished walking to the Ficus mucuso',
        why: 'my act ended',
        events: [
          'A snake lies still 4 m north; 2 group members nearby have not seen it',
          'A stranger male pant-hooted from the east, about 80 m away',
        ],
        near: [
          'Tavuni(ally,M,alpha,8m,forage)',
          'Nkeru(community,F,r3,14m,groom)',
          'Koruza(rival,M,r4,22m,travel)',
        ],
        graph_mem: 'known:Ficus#10042(+5,200m), Mimusops#10088(+3,450m); ripe:Ficus(92%); hazard:viper(2h ago)',
      },
      questions: {
        action: {
          type: 'choice',
          instructions: 'Choose the target for this activity.',
          criteria,
        },
      },
    };
    enforcePacketTokenBudget(pkt, PACKET_V2_MAX_TOKENS);
    const tok = estimateTokensV2(pkt);
    assert.ok(tok <= PACKET_V2_MAX_TOKENS, `dense ${nOpts}-option packet exceeded 256 tokens: ${tok}`);
    assert.equal(Object.keys(pkt.questions.action.criteria).length, nOpts, `all ${nOpts} options preserved`);
  }

  // Also verify buildPacketV2 itself (Stage-2 target menu where buildCriteria(true) replaces action.criteria!)
  // stays strictly <= 256 tokens up to 24 options (catches stale criteria reference in terminalFallbackSteps).
  const world = createWorld(48, { profile: 'field', params: { ...workingBase, ...V2_SWITCHES } });
  for (let t = 0; t < 600; t++) tickWorld(world);
  const focal = world.chimps.find(ch => ch.alive && ch.age >= 15)!;
  const req = buildLegalRequest(world, focal, { phaseMenu: false, flat: true });
  for (const nOpts of [12, 16, 20, 24]) {
    const cands = Array.from({ length: nOpts }, (_, i) => ({
      ...req.context.candidates[i % req.context.candidates.length],
      action: 'travel' as const,
      about: { form: 'tree' as const, place: 'Ficus mucuso', distM: 120 + i * 75, dir: 'east' as const },
      value: { distM: 120 + i * 75, kcalH: 410 - i * 10, share: 0.8, cropKcal: 1500, company: 1.2 },
    }));
    const pktBuilt = buildPacketV2({
      ...req.context,
      resourceChoice: 'target',
      resourceKinds: ['go_to_food'],
      stimuli: [
        'A snake lies still 4 m north; 2 group members nearby have not seen it',
        'A stranger male pant-hooted from the east, about 80 m away',
      ],
      candidates: cands,
    }, PACKET_V2_MAX_TOKENS);
    const tokBuilt = estimateTokensV2(pktBuilt);
    assert.ok(tokBuilt <= PACKET_V2_MAX_TOKENS, `buildPacketV2 dense ${nOpts}-option target menu exceeded 256: ${tokBuilt}`);
    assert.equal(Object.keys(pktBuilt.questions.action.criteria).length, nOpts, `all ${nOpts} target options preserved`);
  }
});

test('v11 Round 2 Bug 18: vec-env nightExposedH uses daylight <= 0.03 (matching dayPhase night) rather than daylight < 0.1', () => {
  // 1. Dawn twilight window: tH=0..0.05 starts at daylight=0.0698 (strictly inside (0.03, 0.1)) and rises monotonically
  //    without ever hitting daylight <= 0.03. Under old `daylight < 0.1` bug, active chimps accumulated nightExposedH > 0;
  //    with `daylight <= 0.03`, every single bout & terminal integral must have nightExposedH === 0.
  const dawnEnv = new VectorizedChimpEnv({
    seeds: [48],
    burnInDays: 0,
    horizonDays: 0.01,
    minAge: 0,
    flatMenu: false,
    includeTensor: false,
    includePacket: false,
    includeBioMeta: true,
  });
  let dawnActiveDecisions = 0;
  let dawnNightExposedSum = 0;
  while (!dawnEnv.allDone) {
    const batch = dawnEnv.collectBatch();
    if (!batch.length) break;
    for (const it of batch) {
      if (it.bioMeta?.boutIntegral) dawnNightExposedSum += it.bioMeta.boutIntegral.nightExposedH;
    }
    dawnEnv.applyActions(batch.map(it => {
      const opts = it.bioMeta?.options ?? [];
      const active = opts.find(o => o.action !== 'rest' && o.action !== 'nest' && o.action !== 'shelter');
      if (active) dawnActiveDecisions++;
      return { reqId: it.reqId, index: active ? active.idx : 0 };
    }));
  }
  for (const term of dawnEnv.collectTerminalRewards()) {
    if (term.boutIntegral) dawnNightExposedSum += term.boutIntegral.nightExposedH;
  }
  assert.ok(dawnActiveDecisions > 10, `expected >10 active non-resting decisions during dawn twilight (got ${dawnActiveDecisions})`);
  assert.equal(dawnNightExposedSum, 0, `dawn twilight (0.03 < daylight < 0.1) must accumulate 0 nightExposedH (got ${dawnNightExposedSum})`);

  // 2. True night window: tH=13.2..13.92 has daylight <= 0.03 -> active non-resting choices MUST accumulate nightExposedH > 0
  const nightEnv = new VectorizedChimpEnv({
    seeds: [48],
    burnInDays: 0.55,
    horizonDays: 0.03,
    minAge: 0,
    flatMenu: false,
    includeTensor: false,
    includePacket: false,
    includeBioMeta: true,
  });
  let nightExposedSum = 0;
  while (!nightEnv.allDone) {
    const batch = nightEnv.collectBatch();
    if (!batch.length) break;
    for (const it of batch) {
      if (it.bioMeta?.boutIntegral) nightExposedSum += it.bioMeta.boutIntegral.nightExposedH;
    }
    nightEnv.applyActions(batch.map(it => {
      const opts = it.bioMeta?.options ?? [];
      const active = opts.find(o => o.action !== 'rest' && o.action !== 'nest' && o.action !== 'shelter');
      return { reqId: it.reqId, index: active ? active.idx : 0 };
    }));
  }
  for (const term of nightEnv.collectTerminalRewards()) {
    if (term.boutIntegral) nightExposedSum += term.boutIntegral.nightExposedH;
  }
  assert.ok(nightExposedSum > 0, `true night (daylight <= 0.03) active bouts must accumulate nightExposedH > 0 (got ${nightExposedSum})`);
});
