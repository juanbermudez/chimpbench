import assert from 'node:assert/strict';
import test from 'node:test';
import workingBase from '../data/presets/M6-W50.json';
import { createWorld, tickWorld } from '../src/simulation';
import { buildLegalRequest, legalTargetRequest } from '../src/sim/request';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS, PACKET_V2_VERSION } from '../src/kernel/packet-v2';
import { OBS_DIM, observeTensor, OPT_DIM } from '../src/rl/tensor';

test('v2 canonical packet stays <= 256 conservative tokens across Stage-1 and Stage-2 (including 8-tree go_to_food) with zero rule leaks', () => {
  const world = createWorld(48, {
    profile: 'field',
    params: { ...workingBase, observeV4: 1, observeV5: 1, menuParity: 1, resourceTargets: 1, activityFirst: 2 },
  });

  // Step through 2 simulated days so tree memories accumulate and 8-tree go_to_food menus occur
  let stage1Count = 0, stage2Count = 0, foodTargetCount = 0, maxTok = 0;
  const sampleTicks = new Set([600, 1400, 2400, 3600, 4800, 7200]);

  for (let t = 1; t <= 7200; t++) {
    tickWorld(world);
    if (!sampleTicks.has(t)) continue;
    for (const c of world.chimps) {
      if (!c.alive || c.age < 8) continue;
      const req = buildLegalRequest(world, c);
      const pkt1 = buildPacketV2(req.context);
      const tok1 = estimateTokensV2(pkt1);
      stage1Count++;
      if (tok1 > maxTok) maxTok = tok1;
      assert.equal(pkt1.version, PACKET_V2_VERSION);
      assert.ok(tok1 <= PACKET_V2_MAX_TOKENS, `Stage-1 packet exceeded ${PACKET_V2_MAX_TOKENS} tokens: ${tok1}`);
      assert.equal(Object.keys(pkt1.questions.action.criteria).length, req.options.length);
      assert.equal('urgent' in pkt1.state, false, 'no urgent rule line');

      // Also check numeric tensor
      const ten1 = observeTensor(req.context);
      assert.equal(ten1.obs.length, OBS_DIM);
      assert.equal(ten1.options.length, req.options.length);
      assert.ok(ten1.obs.every(v => Number.isFinite(v)), 'obs finite');
      for (const row of ten1.options) {
        assert.equal(row.length, OPT_DIM);
        assert.ok(row.every(v => Number.isFinite(v)), 'opt row finite');
      }

      // Check every Stage-2 target menu
      for (let k = 0; k < req.options.length; k++) {
        const tReq = legalTargetRequest(req, k);
        if (!tReq) continue;
        stage2Count++;
        if (req.context.resourceKinds?.[k] === 'go_to_food') foodTargetCount++;
        const pkt2 = buildPacketV2(tReq.context);
        const tok2 = estimateTokensV2(pkt2);
        if (tok2 > maxTok) maxTok = tok2;
        assert.ok(tok2 <= PACKET_V2_MAX_TOKENS, `Stage-2 packet (${req.context.resourceKinds?.[k]}, ${tReq.options.length} opts) exceeded ${PACKET_V2_MAX_TOKENS} tokens: ${tok2}`);
        assert.equal(Object.keys(pkt2.questions.action.criteria).length, tReq.options.length);

        const ten2 = observeTensor(tReq.context);
        assert.equal(ten2.obs.length, OBS_DIM);
        assert.equal(ten2.options.length, tReq.options.length);
        assert.equal(ten2.obs[OBS_DIM - 1], 1, 'is_stage2 flag set');
      }
    }
  }

  assert.ok(stage1Count >= 100, `checked ${stage1Count} Stage-1 packets`);
  assert.ok(stage2Count >= 50, `checked ${stage2Count} Stage-2 packets`);
  assert.ok(foodTargetCount >= 10, `checked ${foodTargetCount} go_to_food target packets`);
  assert.ok(maxTok <= PACKET_V2_MAX_TOKENS, `max token estimate ${maxTok} <= ${PACKET_V2_MAX_TOKENS}`);
});
