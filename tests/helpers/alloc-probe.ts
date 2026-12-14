// Child process of tests/render-alloc.test.ts (gate GP-1): runs the 49-animal stage and reports what the creature
// layer's update allocates once it is warm. Needs --expose-gc: the heap is collected once before the measured frames
// (so they start on an empty new space) and never during them. Prints one JSON line.
//
//   node --expose-gc --import tsx tests/helpers/alloc-probe.ts [warm-up frames] [measured frames] [--sites] [--rig]
//
// --rig measures the rig's kernels alone instead of the layer: for 49 skeletons a frame, one whole solve with head
// aim, head lag and a bend hint, limb solves, the trunk solve, the ground probe and the skinning rows.
//
// --sites adds the functions that allocated during the measured frames (sampling heap profiler, a sample every 2 KiB
// on average), for finding the line when the gate fails. Use it with a few hundred frames.
import inspector from 'node:inspector';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import { B, beginBendHint, boneWorldAt, createBendHint, createFK, lowestPointTo, solveFK, solveLimbs, solveTrunk, writeSkinAt, ROW_TEXELS } from '../../src/render/creatures/rig';
import { createStage } from './creature-stage';
import { seededSolve, type SeededSolve } from './rig-fixture';

const args = process.argv.slice(2), sites = args.includes('--sites'), rig = args.includes('--rig'), nums = args.filter(a => !a.startsWith('--')).map(Number);
const warm = nums[0] ?? 3000, frames = nums[1] ?? 10000, DT = 1 / 60;
const collect = (globalThis as { gc?: () => void }).gc;
if (!collect) throw new Error('alloc-probe needs --expose-gc');

const newSpace = () => { const s = v8.getHeapSpaceStatistics(); for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size; return -1; };
/** Bytes the new space holds before a collection must run: with a fixed semi-space, what each collection stands for. */
const newSpaceRoom = () => { const s = v8.getHeapSpaceStatistics(); for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size + s[i].space_available_size; return -1; };
const gcs: { kind: number; at: number }[] = [];
const observer = new PerformanceObserver(list => { for (const e of list.getEntries()) gcs.push({ kind: (e as unknown as { detail?: { kind?: number } }).detail?.kind ?? -1, at: e.startTime }); });
observer.observe({ entryTypes: ['gc'] });

// The rig alone: 49 seeded skeletons (poses with IK on a seeded subset of limbs, a third aiming the head, a quarter
// with head lag), solved the way a frame solves them, through the entry points the layer's frame uses. Results go
// into typed arrays only.
const ANIMALS = 49;
const solved: SeededSolve[] = [], trunks = rig ? Array.from({ length: ANIMALS }, () => createFK()) : [], bends = rig ? Array.from({ length: ANIMALS }, () => createBendHint()) : [];
if (rig) for (let k = 0; k < ANIMALS; k++) solved.push(seededSolve(k));
const rigRows = new Float32Array(rig ? ROW_TEXELS * 4 * ANIMALS : 0), lows = new Float64Array(ANIMALS);
const origins = solved.map(s => Float64Array.of(s.origin[0], s.origin[1], s.origin[2], s.lift)), boneP = new Float32Array(3), boneQ = new Float32Array(4);
function rigFrame(f: number) {
  for (let k = 0; k < ANIMALS; k++) {
    const s = solved[k], v = s.pose.v, bend = bends[k];
    // The pose moves a little every frame so no result can be reused.
    v[(f + k) % 90] += 0.001;
    beginBendHint(bend, s.fk, DT);
    solveFK(s.pose, s.morph, s.fk, s.look, bend, s.lag ?? undefined);
    lowestPointTo(s.fk, s.morph, lows, k);
    solveLimbs(s.pose, s.morph, s.fk, 1 + (f + k) % 15, bend);
    solveTrunk(s.pose, s.morph, trunks[k]);
    boneWorldAt(s.fk, s.bodyQ, origins[k], B.head, boneP, boneQ);
    writeSkinAt(s.fk, s.morph, s.bodyQ, origins[k], rigRows, k * ROW_TEXELS * 4, s.pose);
  }
}
const stage = rig ? null : createStage();
if (stage) await stage.ready();
const frame: (f: number) => void = stage ? () => stage.step(DT) : rigFrame;
for (let f = 0; f < warm; f++) frame(f);
const clips = new Set<string>();
if (stage) for (const id of stage.ids) clips.add(stage.anim(id).clip);

let session: inspector.Session | null = null;
if (sites) {
  session = new inspector.Session(); session.connect();
  session.post('HeapProfiler.startSampling', { samplingInterval: 2048, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
}
collect(); collect();
// What reading the statistics costs by itself, so it is not charged to the layer.
const room = newSpaceRoom();
const probe0 = newSpace(), probe1 = newSpace(), overhead = probe1 - probe0;
const before = newSpace(), t0 = performance.now();
for (let f = 0; f < frames; f++) frame(warm + f);
const t1 = performance.now(), after = newSpace();
await new Promise(resolve => setTimeout(resolve, 50)); // gc entries are delivered on a later turn
observer.disconnect();

interface Site { name: string; where: string; bytes: number }
let top: Site[] | undefined;
if (session) {
  const done = session;
  top = await new Promise<Site[]>((resolve, reject) => done.post('HeapProfiler.stopSampling', (err, result) => {
    if (err) { reject(err); return; }
    const out = new Map<string, Site>();
    const walk = (node: inspector.HeapProfiler.SamplingHeapProfileNode) => {
      if (node.selfSize > 0) {
        const f = node.callFrame, where = `${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`, key = `${f.functionName}@${where}`;
        const s = out.get(key) ?? { name: f.functionName || '(anonymous)', where, bytes: 0 };
        s.bytes += node.selfSize; out.set(key, s);
      }
      node.children.forEach(walk);
    };
    walk(result.profile.head);
    resolve([...out.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 30));
  }));
  session.disconnect();
}
const during = gcs.filter(g => g.at >= t0 && g.at <= t1);
process.stdout.write(`${JSON.stringify({
  node: process.version, what: rig ? 'rig' : 'layer', animals: stage ? stage.ids.length : ANIMALS, clips: [...clips].sort(), warm, frames,
  gc: during.length, newSpaceGrowth: after - before - overhead, overhead, room,
  // Each collection during the frames stands for about one new space of allocation (exact enough with a fixed
  // semi-space: --min-semi-space-size and --max-semi-space-size); with none, the growth is the allocation.
  allocatedPerFrame: (during.length * room + Math.max(0, after - before - overhead)) / frames, msPerFrame: (t1 - t0) / frames, sites: top,
})}\n`);
stage?.dispose();
