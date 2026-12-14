// Gate GP-1: what the creature layer allocates per frame once it is warm. Measured in a child process
// (tests/helpers/alloc-probe.ts) so the test runner's own garbage is not counted: 3,000 warm-up frames, one forced
// collection, then the measured frames with none forced, counting garbage collections and the growth of V8's new space.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

interface Probe { what: string; animals: number; clips: string[]; warm: number; frames: number; gc: number; newSpaceGrowth: number; room: number; allocatedPerFrame: number; msPerFrame: number }
function probe(flags: string[], args: string[]): Probe {
  const r = spawnSync(process.execPath, ['--expose-gc', ...flags, '--import', 'tsx', 'tests/helpers/alloc-probe.ts', ...args], { encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as Probe;
}

test('GP-1 (rig): solving, probing and skinning 49 skeletons for 10,000 frames allocates nothing', () => {
  // The whole solve with head aim, head lag and a bend hint, limb solves, the trunk solve, the ground probe, a bone's
  // world frame and the skinning rows, through the entry points the layer's frame uses (rig.ts). Before the solver
  // stopped passing numbers between its functions this was about 220 KiB a frame.
  const p = probe([], ['3000', '10000', '--rig']);
  assert.equal(p.what, 'rig'); assert.equal(p.animals, 49); assert.equal(p.frames, 10000);
  assert.equal(p.gc, 0, `${p.gc} garbage collections in 10,000 frames`);
  assert.ok(p.newSpaceGrowth <= 64 * 1024, `new space grew ${p.newSpaceGrowth} B (at most 64 KiB; an average of 6.5 B a frame would fail)`);
});

test('GP-1 (layer) is not met yet: the whole update still allocates, and may not allocate more than it does now', () => {
  // The gate is zero collections and at most 64 KiB over 10,000 updates of 49 animals. The layer is not there: with
  // the rig's kernels clean it allocates about 145 KiB a frame (480 KiB before ABI v2, same probe, same stage). What
  // is left is numbers boxed on their way through calls V8 does not inline, in this order of size: the path sampler
  // (motion.ts sampleSmooth), labels.ts, creatures.ts (updateMotion, plantContacts, evaluatePose, update), the
  // terrain callback's return value, util.ts hash01, social.ts, the clips in poses.ts, secondary.ts and idle.ts.
  // Clearing them means array-based signatures across those modules; until then this ceiling only ever goes down.
  //
  // With the new space fixed at 1 MiB each collection stands for about 1 MiB allocated, so collections times that
  // size over the frames is the allocation rate.
  const CEILING = 190 * 1024;
  const p = probe(['--min-semi-space-size=1', '--max-semi-space-size=1'], ['3000', '2000']);
  assert.equal(p.what, 'layer'); assert.equal(p.animals, 49);
  for (const clip of ['walk', 'climb', 'groom', 'carryDorsal']) assert.ok(p.clips.includes(clip), `${clip} on stage: ${p.clips.join(', ')}`);
  assert.ok(p.clips.some(c => c === 'display' || c === 'swagger' || c === 'pantHoot'), `a display on stage: ${p.clips.join(', ')}`);
  assert.ok(p.room > 900 * 1024 && p.room < 1100 * 1024, `new space of ${p.room} B`);
  assert.ok(p.allocatedPerFrame <= CEILING, `${Math.round(p.allocatedPerFrame)} B allocated per frame (${p.gc} collections in ${p.frames} frames), over the ceiling of ${CEILING}`);
  // When this starts to fail the layer has reached the gate: replace this test with the rig test's two assertions.
  assert.ok(p.gc > 0, 'the layer now allocates nothing: assert the gate itself (0 collections, 64 KiB) instead of the ceiling');
});
