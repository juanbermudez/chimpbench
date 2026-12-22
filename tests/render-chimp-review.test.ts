import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readJson, sha256 } from '../scripts/assets/canonical';
import type { Blueprint } from '../scripts/assets/chimp-poses';
import { readGlb, writeGlb } from '../scripts/assets/pack-glb';
import { reviewAdult } from '../scripts/assets/review-chimp';

const source = 'scripts/assets/inputs/chimp-adult.blueprint.json';
const blueprint = readJson<Blueprint>(source);
const bytes = readFileSync('public/models/chimp/male-lod3.6db6770a1d6838ea.glb');

function editGlb(edit: (doc: {
  nodes: { name: string; translation: number[]; extras: { chimpbench: { generator: string } } }[];
  meshes: { name: string; primitives: { attributes: Record<string, number>; targets: { POSITION: number }[] }[] }[];
}) => void) {
  const { json, bin } = readGlb(bytes);
  assert.ok(json && typeof json === 'object' && 'nodes' in json && Array.isArray(json.nodes) &&
    'meshes' in json && Array.isArray(json.meshes));
  edit({ nodes: json.nodes, meshes: json.meshes });
  return writeGlb(json, bin);
}

test('the CLI reports the actual adult, a separately identified candidate and a failed recheck in the same output directory', t => {
  mkdirSync('artifacts', { recursive: true });
  const out = mkdtempSync('artifacts/chimp-review-');
  t.after(() => rmSync(out, { recursive: true }));
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--import', 'tsx', 'scripts/assets/review-chimp.ts', '--out', out, ...args], { encoding: 'utf8' });
  const receipt = () => JSON.parse(readFileSync(join(out, 'review.json'), 'utf8'));
  const brief = () => readFileSync(join(out, 'brief.md'), 'utf8');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const r = receipt();
  assert.equal(r.technical, 'pass');
  assert.equal(r.visualReview, 'pending');
  assert.equal(r.candidate.sha256, sha256(bytes));
  assert.equal(r.candidate.matchesReference, true);
  assert.equal(r.rig.joints.length, 33);
  assert.equal(r.rig.joints.find((j: { bone: string }) => j.bone === 'jaw').parent, 'head');
  assert.deepEqual(r.parts.map((p: { triangles: number }) => p.triangles), [4662, 4004, 1096, 1056, 1536]);
  assert.equal(r.groomRoots, 256);
  assert.ok(Math.abs(r.bodyBindSizeM[2] - blueprint.reference.bodyBindSizeM[2]) < 0.001);
  assert.ok(r.groomedBindSizeM[2] > r.bodyBindSizeM[2]);
  const [half, full] = r.poses.lidDropM;
  for (const side of ['left', 'right']) {
    assert.ok(full[side] > 0.008 && full[side] < 0.009);
    assert.ok(Math.abs(half[side] * 2 - full[side]) < 1e-6);
  }
  assert.equal(r.poses.walk.frames, 65);
  assert.equal(r.poses.walk.feet.length, 4);
  const toe = r.poses.walk.feet.find((f: { bone: string }) => f.bone === 'toeL');
  assert.ok(toe.maxMeshDriftM > 0.001 && toe.maxProbeDriftM < 0.00001);
  for (const f of r.poses.walk.feet) {
    assert.ok(f.maxProbeDriftM < 0.001 && f.maxProbeGapM < 0.001);
    assert.ok(f.maxMeshDriftM < 0.003 && f.peakMeshSwingM > 0.015);
    assert.ok(f.minMeshYM > 0.002 && f.maxMeshYM < 0.006);
    assert.ok(f.peakSwingM > 0.015);
  }
  assert.match(brief(), /front and side/);
  assert.match(brief(), /silhouette groom/);
  assert.match(brief(), /pantHoot/);

  const candidate = join(out, 'edit.glb');
  const edit = editGlb(doc => { doc.nodes[0].extras.chimpbench.generator = 'local edit'; });
  writeFileSync(candidate, edit);
  const variant = run('--candidate', candidate);
  assert.equal(variant.status, 0, variant.stderr);
  assert.equal(receipt().candidate.sha256, sha256(edit));
  assert.equal(receipt().candidate.matchesReference, false);
  assert.equal(receipt().declared.generator, 'local edit');
  assert.equal(receipt().reference.sha256, r.candidate.sha256);

  const settings = join(out, 'strict.json');
  const strict = structuredClone(blueprint);
  strict.reviewLimitsM.maxMeshGap = 0.001;
  writeFileSync(settings, JSON.stringify(strict));
  const failed = run('--blueprint', settings, '--candidate', candidate);
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /stand frame 0 fingL2 skinned mesh gap/);
  assert.equal(receipt().technical, 'fail');
  assert.match(brief(), /skinned mesh gap/);
  assert.equal(sha256(readFileSync(candidate)), sha256(edit));
});

test('a valid header cannot conceal an edited pivot or a dead right eyelid', async () => {
  const jaw = editGlb(doc => { doc.nodes.find(n => n.name === 'jaw')!.translation[1] += 0.015; });
  await assert.rejects(reviewAdult(jaw, blueprint), /jaw bind pivot/);
  const blink = editGlb(doc => {
    const targets = doc.meshes.find(m => m.name === 'face')!.primitives[0].targets;
    targets[18] = targets[17];
  });
  await assert.rejects(reviewAdult(blink, blueprint), /LID_blink_R/);
});

test('groom UVs must identify a single root across each triangle', async () => {
  const bad = editGlb(doc => {
    const { attributes } = doc.meshes.find(m => m.name === 'groom')!.primitives[0];
    attributes.TEXCOORD_1 = attributes.TEXCOORD_0;
  });
  await assert.rejects(reviewAdult(bad, blueprint), /groom triangle 0 crosses root UVs/);
});

test('the blueprint rejects misplaced anchors, unknown bones and invalid sample times', async () => {
  const edited = structuredClone(blueprint);
  edited.sockets.eyeL.bindM[0] *= -1;
  await assert.rejects(reviewAdult(bytes, edited), /eyeL landmark/);
  edited.sockets.eyeL.bone = 'skull';
  await assert.rejects(reviewAdult(bytes, edited), /socket eyeL/);
  edited.sockets = blueprint.sockets;
  edited.poses.groom.seconds = -1;
  await assert.rejects(reviewAdult(bytes, edited), /groom.seconds/);
});
