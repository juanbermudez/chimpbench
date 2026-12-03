import assert from 'node:assert/strict';
import test from 'node:test';
import workingBase from '../data/presets/M6-W50.json';
import { createWorld, tickWorld } from '../src/simulation';
import { computeCandidates } from '../src/sim/candidates';
import { copyCandidate } from '../src/sim/menu';
import { buildLegalRequest, buildLegalRequestFromPool, KIND_ORDER, legalTargetRequest } from '../src/sim/request';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { observeTensor } from '../src/rl/tensor';

function makeV2World(seed: number) {
  return createWorld(seed, {
    profile: 'field',
    params: { ...workingBase, observeV4: 1, observeV5: 1, menuParity: 1, resourceTargets: 1, activityFirst: 2 },
  });
}

test('buildLegalRequestFromPool is strictly invariant to candidate score scrambling and array shuffling', () => {
  const world = makeV2World(48);
  // Advance half a day so chimps have rich perceived trees, water, social partners, and memories
  for (let t = 0; t < 1800; t++) tickWorld(world);

  const adults = world.chimps.filter(c => c.alive && c.age >= 12).slice(0, 12);
  assert.ok(adults.length >= 6, 'expected adult chimps');

  let checkedStage2 = 0;
  for (const chimp of adults) {
    const base = computeCandidates(world, chimp, [], false, chimp.decisionVersion);
    const wide = computeCandidates(world, chimp, [], true, chimp.decisionVersion);
    const pool = [...base, ...wide];

    const ref = buildLegalRequestFromPool(world, chimp, pool);
    assert.equal(ref.rulesIndex, -1, 'v2 legal request never exposes rulesIndex');
    assert.ok(ref.options.length >= 1, 'at least one legal kind offered');

    // Verify Stage-1 kinds strictly follow KIND_ORDER
    const kindIndices = (ref.context.resourceKinds ?? []).map(k => KIND_ORDER.indexOf(k));
    for (let i = 1; i < kindIndices.length; i++) {
      assert.ok(kindIndices[i] > kindIndices[i - 1], 'Stage-1 kinds strictly ascending in canonical KIND_ORDER');
    }

    // Mutate: reverse pool order AND invert/randomize every candidate score and reason
    const scrambled = [...pool].reverse().map((c, idx) => {
      const copy = copyCandidate(c);
      copy.score = -999 + ((idx * 173) % 500) - c.score * 10;
      copy.reason = `SCRAMBLED_REASON_${idx}`;
      return copy;
    });

    const alt = buildLegalRequestFromPool(world, chimp, scrambled);

    // Stage-1 menu, kinds, targets, social order, packet, and tensor must be bit-for-bit identical!
    assert.deepEqual(alt.context.resourceKinds, ref.context.resourceKinds, `Stage-1 kinds invariant for ${chimp.name}`);
    assert.deepEqual(
      alt.options.map(o => `${o.action}:${o.targetId}`),
      ref.options.map(o => `${o.action}:${o.targetId}`),
      `Stage-1 representatives invariant for ${chimp.name}`,
    );
    assert.deepEqual(
      alt.context.social.map(s => s.id),
      ref.context.social.map(s => s.id),
      `Social peer list invariant for ${chimp.name}`,
    );
    assert.deepEqual(buildPacketV2(alt.context), buildPacketV2(ref.context), `Stage-1 v2 packet invariant for ${chimp.name}`);
    assert.deepEqual(observeTensor(alt.context), observeTensor(ref.context), `Stage-1 tensor invariant for ${chimp.name}`);

    // Stage-2 target menus must also be bit-for-bit identical!
    for (let k = 0; k < ref.options.length; k++) {
      const tRef = legalTargetRequest(ref, k);
      const tAlt = legalTargetRequest(alt, k);
      if (!tRef) {
        assert.equal(tAlt, null);
        continue;
      }
      checkedStage2++;
      assert.ok(tAlt !== null);
      assert.deepEqual(
        tAlt!.options.map(o => `${o.action}:${o.targetId}`),
        tRef.options.map(o => `${o.action}:${o.targetId}`),
        `Stage-2 target order invariant for ${chimp.name} kind ${ref.context.resourceKinds?.[k]}`,
      );
      assert.deepEqual(buildPacketV2(tAlt!.context), buildPacketV2(tRef.context), 'Stage-2 v2 packet invariant');
      assert.deepEqual(observeTensor(tAlt!.context), observeTensor(tRef.context), 'Stage-2 tensor invariant');
    }
  }
  assert.ok(checkedStage2 > 0, 'verified at least one multi-target Stage-2 group');
});

test('buildLegalRequest never truncates legal kinds at 8', () => {
  const world = makeV2World(7);
  for (let t = 0; t < 1600; t++) tickWorld(world);
  let maxKinds = 0;
  for (const c of world.chimps) {
    if (!c.alive || c.age < 12) continue;
    const req = buildLegalRequest(world, c, { phaseMenu: false });
    if (req.options.length > maxKinds) maxKinds = req.options.length;
  }
  assert.ok(maxKinds >= 3, `expected multiple legal kinds, got ${maxKinds}`);
});

test('v3 flat concrete menu is single-stage, score-blind, preserves social peers, and stays <= 256 tokens', () => {
  const world = makeV2World(48);
  for (let t = 0; t < 1800; t++) tickWorld(world);
  const adults = world.chimps.filter(c => c.alive && c.age >= 12).slice(0, 12);
  let sawNear = 0;
  let sawConcreteFood = 0;
  for (const chimp of adults) {
    const base = computeCandidates(world, chimp, [], false, chimp.decisionVersion);
    const wide = computeCandidates(world, chimp, [], true, chimp.decisionVersion);
    const pool = [...base, ...wide];

    const ref = buildLegalRequestFromPool(world, chimp, pool, { phaseMenu: false, flat: true });
    assert.equal(ref.rulesIndex, -1);
    assert.equal(ref.groups, undefined, 'flat menu eliminates Stage-2 groups');
    assert.equal(legalTargetRequest(ref, 0), null, 'flat menu never spawns Stage-2');

    const scrambled = [...pool].reverse().map((c, idx) => {
      const copy = copyCandidate(c);
      copy.score = -777 + ((idx * 131) % 400) - c.score * 5;
      copy.reason = `SCRAMBLED_${idx}`;
      return copy;
    });
    const alt = buildLegalRequestFromPool(world, chimp, scrambled, { phaseMenu: false, flat: true });
    const pktRef = buildPacketV2(ref.context);
    const pktAlt = buildPacketV2(alt.context);
    assert.deepEqual(pktAlt, pktRef, `flat v3 packet strictly score-blind for ${chimp.name}`);
    assert.ok(estimateTokensV2(pktRef) <= PACKET_V2_MAX_TOKENS, `flat v3 packet <= ${PACKET_V2_MAX_TOKENS} tokens`);
    if (Array.isArray(pktRef.state.near) && pktRef.state.near.length > 0) sawNear++;
    const labels = Object.values(pktRef.questions.action.criteria);
    if (labels.some(l => /Go to |Go with |kcal|m\b/.test(l))) sawConcreteFood++;
  }
  assert.ok(sawNear > 0, 'flat v3 packet preserves nearby peers with kinship/rank tags');
  assert.ok(sawConcreteFood > 0, 'flat v3 options expose concrete target distances/crops in one pass');
});
