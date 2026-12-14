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

test('GP-1 (layer): 10,000 paired Phase A (collectSupports) + Phase B (update) frames on 49 animals allocate nothing', () => {
  // Run both Phase A (collectSupports) and Phase B (update) in an isolated child process with --expose-gc so
  // the test runner's own allocations are excluded: 3,000 warm-up frames, forced collection, then 10,000 measured
  // paired frames with zero collections and <= 64 KiB new-space growth. Phase A runs immediately before Phase B
  // after creature-stage advances its world and clock (matching EnvPasses phase order).
  const script = `
    import { PerformanceObserver, performance } from 'node:perf_hooks';
    import v8 from 'node:v8';
    import { createStage } from './tests/helpers/creature-stage.ts';
    const collect = globalThis.gc;
    if (!collect) throw new Error('needs --expose-gc');
    const newSpace = () => {
      const s = v8.getHeapSpaceStatistics();
      for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size;
      return -1;
    };
    const gcs = [];
    const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) gcs.push(e.startTime); });
    obs.observe({ entryTypes: ['gc'] });
    const stage = createStage();
    await stage.ready();
    const rawUpdate = stage.layer.update;
    stage.layer.update = (f) => { stage.layer.collectSupports(f); rawUpdate(f); };
    for (let f = 0; f < 3000; f++) stage.step(1 / 60);
    const clips = new Set();
    for (const id of stage.ids) clips.add(stage.anim(id).clip);
    const serialBefore = stage.layer.kinetic.loads.serial;
    collect(); collect();
    const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
    const before = newSpace(), t0 = performance.now();
    for (let f = 0; f < 10000; f++) stage.step(1 / 60);
    const t1 = performance.now(), after = newSpace();
    const serialAfter = stage.layer.kinetic.loads.serial;
    await new Promise(resolve => setTimeout(resolve, 50));
    obs.disconnect();
    const during = gcs.filter(t => t >= t0 && t <= t1);
    process.stdout.write(JSON.stringify({
      what: 'layer', animals: stage.ids.length, clips: [...clips].sort(), warm: 3000, frames: 10000,
      serialDelta: serialAfter - serialBefore,
      gc: during.length, newSpaceGrowth: after - before - overhead, overhead,
      allocatedPerFrame: Math.max(0, after - before - overhead) / 10000, msPerFrame: (t1 - t0) / 10000,
    }) + '\\n');
    stage.dispose();
  `;
  const r = spawnSync(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const p = JSON.parse(r.stdout.trim().split('\n').pop()!) as Probe & { serialDelta: number };
  assert.equal(p.what, 'layer'); assert.equal(p.animals, 49); assert.equal(p.frames, 10000);
  assert.equal(p.serialDelta, 10000, `Phase A collectSupports ran on all 10,000 measured frames (delta=${p.serialDelta})`);
  for (const clip of ['walk', 'climb', 'groom', 'carryDorsal']) assert.ok(p.clips.includes(clip), `${clip} on stage: ${p.clips.join(', ')}`);
  assert.ok(p.clips.some(c => c === 'display' || c === 'swagger' || c === 'pantHoot'), `a display on stage: ${p.clips.join(', ')}`);
  assert.equal(p.gc, 0, `${p.gc} garbage collections in 10,000 paired Phase A+B frames`);
  assert.ok(p.newSpaceGrowth <= 64 * 1024, `new space grew ${p.newSpaceGrowth} B in 10,000 paired Phase A+B frames (at most 64 KiB)`);
});
