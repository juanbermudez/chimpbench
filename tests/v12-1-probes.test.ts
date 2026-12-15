import assert from 'node:assert/strict';
import test from 'node:test';
import workingBase from '../data/presets/M6-W50.json';
import { PROBES, probePacketPair, targetMatches } from '../src/rl/probes-v12-1';
import { applyIntervention, createWorld, tickWorld } from '../src/simulation';
import { candidateMeta, V } from '../src/sim/candidates';
import { buildLegalRequest, legalTargetRequest } from '../src/sim/legal';
import type { Candidate } from '../src/types';

test('packet intervention pairs keep the score-blind menu and edit only their rendered field', () => {
  const world = createWorld(301, { profile: 'field', params: { ...workingBase, observeV4: 1, observeV5: 1 } });
  for (let tick = 0; tick < 60; tick++) tickWorld(world);
  const chimp = world.chimps.find(c => c.alive && c.age >= 15)!;
  applyIntervention(world, 'playback-stranger', { troopId: chimp.troopId, position: chimp.position });
  const request = buildLegalRequest(world, chimp, { phaseMenu: false });
  const withPlayback = {
    ...request, context: { ...request.context,
      environment: { ...request.context.environment, partySize: 4 },
      stimuli: ['A stranger male pant-hooted from the west, about 300 m away'],
    },
  };
  const frozen = JSON.stringify(request);
  for (const edit of [...PROBES, 'temperature_down', 'temperature_up', 'name'] as const) {
    const { low, high } = probePacketPair(withPlayback, edit)!;
    assert.deepEqual(low.questions, high.questions, edit);
    const changed = Object.keys(low.state).filter(key => JSON.stringify(low.state[key]) !== JSON.stringify(high.state[key]));
    assert.deepEqual(changed, [edit === 'name' ? 'me' : ['playback', 'temperature_down', 'temperature_up'].includes(edit) ? 'now' : 'body']);
    if (edit === 'hunger') {
      assert.match(String(low.state.body), /res \+10%, gut 80%/);
      assert.match(String(high.state.body), /res -10%, gut 20%/);
    }
  }

  const target = request.groups?.findIndex(options => options.length > 1) ?? -1;
  assert.ok(target >= 0, 'fixture has Stage-2 actions');
  const stage2 = legalTargetRequest(request, target)!;
  const pair = probePacketPair(stage2, 'hunger')!;
  assert.equal(Object.keys(pair.low.questions.action.criteria).length, stage2.options.length);
  assert.deepEqual(pair.low.questions, pair.high.questions);
  assert.equal(JSON.stringify(request), frozen);
});

test('playback classification excludes routine patrol and ordinary pant-hoots', () => {
  const patrol: Candidate = { action: 'patrol', targetId: -1, score: 0, reason: '' };
  const call: Candidate = { ...patrol, action: 'call' };
  assert.equal(targetMatches('playback', patrol), false);
  assert.equal(targetMatches('playback', call), false);
  const approach = { ...patrol };
  const countercall = { ...call };
  candidateMeta.set(approach, { v: V.APPROACH, aux: 0 });
  candidateMeta.set(countercall, { v: V.COUNTERCALL, aux: 0 });
  assert.equal(targetMatches('playback', approach), true);
  assert.equal(targetMatches('playback', countercall), true);
});
