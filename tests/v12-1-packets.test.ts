import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import preset from '../data/presets/M6-W50.json';
import { d1V12Handler } from '../server/d1-v12';
import { buildPacketV2, PACKET_V2_V12_BASE_TOKENS } from '../src/kernel/packet-v2';
import { buildBioMeta, sectorKeyOf } from '../src/rl/bio-meta';
import { DEFAULT_HOMEOSTATIC_WEIGHTS, snapshotHomeostasis } from '../src/rl/reward';
import { VectorizedChimpEnv } from '../src/rl/vec-env';
import { applyIntervention } from '../src/sim/interventions';
import { buildLegalRequest } from '../src/sim/legal';
import { perceive } from '../src/sim/perception';
import { ix } from '../src/sim/state';
import { createWorld } from '../src/simulation';
import type { Candidate, DecisionContext } from '../src/types';

const params = { ...preset, observeV4: 1, observeV5: 1, observeState: 1, resourceTargets: 1, activityFirst: 2 };
const packetOpts = { v12Disambiguate: true, baseMaxTokens: PACKET_V2_V12_BASE_TOKENS };

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

let forwarded = 0;
const decide = d1V12Handler({
  enabled: true,
  upstreamUrl: 'http://127.0.0.1:8712',
  fetch: async (_url, init) => {
    forwarded++;
    const n = Object.keys(JSON.parse(String(init?.body)).packet.questions.action.criteria).length;
    return Response.json({ index: n - 1, probabilities: Array(n).fill(1 / n) });
  },
});

async function assertAccepted(payload: unknown, count: number) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
    method: 'POST',
    url: '/api/providers/d1-v12/decide',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1' },
  }) as unknown as IncomingMessage;
  let body = '';
  const response = { statusCode: 0, setHeader() {}, end(value: string) { body = value; } };
  await decide(request, response as unknown as ServerResponse, () => assert.fail('decide route skipped'));
  assert.equal(response.statusCode, 200, body);
  assert.equal(JSON.parse(body).index, count - 1);
}

test('row 5: frozen legal menus pass d1-v12 validation with every option and Stage-2 rate', async t => {
  const env = new VectorizedChimpEnv({
    seeds: [9011, 9012], horizonDays: 1.5, profile: 'field', params,
    includeBioMeta: true, includePacket: true, ...packetOpts,
  });
  const rng = random(1234567);
  const widths = new Set<number>();
  const totals = { kind: 0, target: 0 };
  let rates = 0;
  const before = forwarded;
  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) break;
    for (const item of batch) {
      assert.ok(item.stage === 'kind' || item.stage === 'target');
      totals[item.stage]++;
      if (item.stage === 'kind') widths.add(item.numOptions);
      const packet = item.packet!;
      const meta = item.bioMeta!;
      const labels = Object.values(packet.questions.action.criteria);
      assert.equal(labels.length, item.numOptions);
      assert.equal(labels.length, meta.options.length);
      assert.match(String(packet.state.body), /^aff -?\d+%, str -?\d+%/);
      if (item.stage === 'target') {
        for (const [i, opt] of meta.options.entries()) {
          if (opt.kcalH === undefined) continue;
          rates++;
          assert.ok(labels[i].startsWith(`${opt.kcalH}k/h `), labels[i]);
        }
      } else {
        assert.ok(meta.options.filter(opt => opt.kind === 'eat_here').length <= 1);
      }
      await assertAccepted({
        worldSeed: 9011 + item.worldIdx, generation: 0, chimpId: item.chimpId,
        stage: item.stage, timeH: item.timeH, packet, bioMeta: meta,
      }, item.numOptions);
    }
    env.applyActions(batch.map(item => ({ reqId: item.reqId, index: Math.floor(rng() * item.numOptions) })));
  }
  assert.ok(totals.kind > 0 && totals.target > 0 && rates > 0);
  assert.equal(forwarded - before, totals.kind + totals.target);
  t.diagnostic(`${totals.kind} kind + ${totals.target} target requests, 0 validation errors, 0/${rates} rates lost; widths ${[...widths].sort((a, b) => a - b)}`);
});

test('row 5: 50 permutations per menu preserve mixed feeding summaries and 9–11 choices', async t => {
  const world = createWorld(9013, { profile: 'field', params });
  const focal = world.chimps[0];
  const base = buildLegalRequest(world, focal, { phaseMenu: false }).context;
  const curr = snapshotHomeostasis(world, focal, DEFAULT_HOMEOSTATIC_WEIGHTS);
  const trees = world.trees.slice(0, 2);
  const fruit = trees.map((tree, i): Candidate => ({
    action: 'forage', targetId: tree.id, score: i, reason: 'private',
    about: { form: 'tree', place: tree.species }, value: { kcalH: [540, 615][i] },
  }));
  const leaves: Candidate = { action: 'forage', targetId: -1, score: 10, reason: 'private', about: { form: 'leaves' }, value: { kcalH: 130 } };
  const kinds = ['eat_here', 'go_to_food', 'rest', 'drink', 'nest', 'groom', 'play', 'keep_with_party', 'go_home', 'confront_strangers', 'escape'] as const;
  const actions = ['forage', 'travel', 'rest', 'drink', 'nest', 'groom', 'play', 'follow', 'travel', 'patrol', 'flee'] as const;
  const rng = random(42);
  for (const width of [9, 10, 11]) {
    const groups: Candidate[][] = [
      [...fruit, leaves],
      fruit.map(c => ({ ...c, action: 'travel', about: { ...c.about, distM: 680 } })),
      ...actions.slice(2, width).map(action => [{ action, targetId: -1, score: 0, reason: '' }]),
    ];
    const context: DecisionContext = {
      ...base, body: { ...base.body, affiliation: 0.04, stress: 0.03 },
      resourceChoice: 'kind', resourceKinds: kinds.slice(0, width), candidates: groups.map(g => g[0]),
    };
    const reference = buildPacketV2(context, 256, { ...packetOpts, groups });
    assert.equal(reference.questions.action.criteria.c0, '2 fruit trees 615 vs leaves 130 k/h');
    assert.match(String(reference.state.body), /^aff 4%, str 3%/);
    for (let attempt = 0; attempt < 50; attempt++) {
      const permuted = groups.map(group => {
        const shuffled = [...group];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        return shuffled;
      });
      const ctx = { ...context, candidates: permuted.map(g => g[0]) };
      const packet = buildPacketV2(ctx, 256, { ...packetOpts, groups: permuted });
      assert.equal(JSON.stringify(packet), JSON.stringify(reference));
      const meta = buildBioMeta(world, focal, ctx, ctx.candidates, curr, undefined, undefined, permuted);
      assert.equal(meta.options[0].fruitTreeCount, 2);
      assert.deepEqual(meta.options[0].treeIds, trees.map(tree => tree.id).sort((a, b) => a - b));
      await assertAccepted({ worldSeed: 9013, generation: 0, chimpId: focal.id, stage: 'kind', timeH: 0, packet, bioMeta: meta }, width);
    }
  }
  t.diagnostic('150 byte-identical permutations across three menus; widths 9, 10 and 11 accepted');
});

test('row 6: biological metadata tracks the perceived caller sector and excludes strangers from peer credit', () => {
  const world = createWorld(9014, { profile: 'field', params: { ...params, playbackDistM: 300, playbackRadiusM: 1000 } });
  const focal = world.chimps.find(c => c.sex === 'male' && c.stage === 'adult')!;
  const caller = applyIntervention(world, 'playback-stranger', { troopId: focal.troopId, position: focal.position })!;
  perceive(world, focal);
  const req = buildLegalRequest(world, focal, { phaseMenu: false });
  const curr = snapshotHomeostasis(world, focal, DEFAULT_HOMEOSTATIC_WEIGHTS);
  const sound = buildBioMeta(world, focal, req.context, req.options, curr).heardThreat!;
  assert.ok(Math.abs(sound.distM - 300) < 1e-8, `fixture playback distance ${sound.distM}`);
  assert.equal(sound.zoneKey, sectorKeyOf(caller.position[0], caller.position[2]));
  assert.notEqual(sound.zoneKey, sectorKeyOf(curr.x, curr.z));

  const partners = world.chimps.filter(p => p !== focal && p.troopId === focal.troopId && p.stage === 'adult' && p.sex === 'male').slice(0, 2);
  const stranger = world.chimps.find(p => p.troopId !== focal.troopId && p.stage === 'adult' && p.sex === 'male')!;
  const unseen = world.chimps.find(p => p !== focal && p.troopId === focal.troopId && !partners.includes(p))!;
  for (const p of [focal, ...partners, stranger, unseen]) p.action = 'patrol';
  ix(focal).seen = [...partners.map(p => p.id), stranger.id];
  const context: DecisionContext = {
    ...req.context,
    focal: { ...req.context.focal, currentAction: 'patrol' },
    own: undefined,
    social: [...partners, stranger].map(p => ({
      id: p.id, name: p.name, sex: 'male', stage: 'adult', ageYears: p.age,
      relation: p === stranger ? 'stranger' : 'ally', rankOrder: p.rankOrder, isAlpha: false, distance: 3,
      bond: 0, action: 'patrol', swelling: 0, injured: false, hasMeat: false, groomedByH: 0.25,
    })),
  };
  const meta = buildBioMeta(world, focal, context, [], curr);
  const expected = partners.map(p => p.id).sort((a, b) => a - b);
  assert.equal(expected.length, 2);
  assert.deepEqual(meta.coalitionPeerIds, expected);
  assert.deepEqual(meta.groomedByPeerIds, expected);
});
