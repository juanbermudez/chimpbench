import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LoadingManager, Matrix4, Vector3, type BufferGeometry } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { AssetManifest } from '../../src/render/assets/types';
import { ADULT_HERO_ID, adultHeroGeometry } from '../../src/render/creatures/body-hero';
import { adultHeroParts, HERO_ABI, type AdultHeroParts } from '../../src/render/creatures/hero-gltf';
import {
  B, BIND, BONES, FACS_NAMES, LIMBS, OFFSET, PARENT, POSE_SIZE, RENDER_SCALE, ROW_ABI, ROW_TEXELS, type BoneName,
} from '../../src/render/creatures/rig';
import { packBody } from '../../src/render/webgpu/tsl-chimp';
import { directRun, invariant, jsonBytes, readJson, sha256 } from './canonical';
import { reviewPoses, type Blueprint } from './chimp-poses';
import { readGlb } from './pack-glb';

const blueprintFile = 'scripts/assets/inputs/chimp-adult.blueprint.json';
const manifestFile = 'public/assets/manifest.json';
const abi = HERO_ABI[2];
const nonempty = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;
const vector = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const isBone = (value: unknown): value is BoneName => typeof value === 'string' && Object.hasOwn(B, value);

function keys(value: object, expected: readonly string[], label: string) {
  invariant(value && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)),
    `Expected ${label} keys ${expected.join(', ')}`);
}

function validateBlueprint(b: Blueprint) {
  invariant(b?.schema === 'chimpbench-adult/v1' && b.reference?.id === ADULT_HERO_ID, 'Expected chimpbench-adult/v1 for ' + ADULT_HERO_ID);
  const ref = b.reference;
  invariant(/^[0-9a-f]{40}$/.test(ref.recoveredAt) && /^[0-9a-f]{64}$/.test(ref.rigHash) &&
    /^[0-9a-f]{64}$/.test(ref.sha256) && nonempty(ref.generator), 'Invalid reference provenance');
  invariant(vector(ref.bodyBindSizeM) && ref.bodyBindSizeM.every(x => x > 0), 'Expected positive XYZ reference.bodyBindSizeM');
  invariant(b.coordinates === 'right-handed, metres, +X animal left, +Y up, +Z forward', 'Use rig.ts bind coordinates');
  keys(b.parts, abi.parts, 'parts');
  for (const [name, part] of Object.entries(b.parts)) {
    invariant(nonempty(part?.review) && Array.isArray(part.weightedBones) && part.weightedBones.length && part.weightedBones.every(isBone),
      `${name} needs review instructions and weightedBones from rig.ts`);
  }
  keys(b.sockets, ['eyeL', 'eyeR', 'earL', 'earR', 'jawJoint', 'lipMidU', 'lipMidL', 'knuckleL', 'knuckleR', 'toeTipL', 'toeTipR'], 'sockets');
  for (const [name, s] of Object.entries(b.sockets)) {
    invariant(isBone(s?.bone) && vector(s.bindM), `Invalid socket ${name} bone or bindM`);
  }
  keys(b.reviewLimitsM, ['maxBindSizeChange', 'minLidDrop', 'maxProbeGap', 'maxProbeDrift', 'maxMeshDrift', 'maxMeshGap', 'minSwingClearance'], 'reviewLimitsM');
  for (const [key, value] of Object.entries(b.reviewLimitsM)) {
    invariant(Number.isFinite(value) && value > 0, `Expected positive reviewLimitsM.${key}`);
  }
  keys(b.handoff, ['reference', 'model', 'motion', 'finish'], 'handoff');
  invariant(Object.values(b.handoff).every(nonempty), 'Every handoff stage needs instructions');
  keys(b.poses, ['portrait', 'stand', 'walk', 'groom', 'pantHoot'], 'poses');
  for (const [name, pose] of Object.entries(b.poses)) {
    invariant(nonempty(pose?.review), `Missing ${name} review instructions`);
    if (name !== 'walk') invariant('seconds' in pose && Number.isFinite(pose.seconds) && pose.seconds >= 0, `Invalid ${name}.seconds`);
  }
  const { limbPhase, speedU } = b.poses.walk;
  invariant([limbPhase, b.seed].every(n => Number.isFinite(n) && n >= 0 && n < 1), 'seed and walk.limbPhase must be in [0, 1)');
  invariant(Number.isFinite(speedU) && speedU > 0, 'Expected a positive walk.speedU');
}

function verifyRig({ parts, scale, offset }: AdultHeroParts) {
  const skeleton = parts.body.skeleton;
  const { bones, boneInverses } = skeleton;
  const near = (actual: Matrix4, expected: Matrix4) =>
    expected.elements.every((v, k) => Math.abs(v - actual.elements[k]) < 1e-6);
  for (const mesh of Object.values(parts)) {
    invariant(mesh.skeleton === skeleton && near(mesh.matrixWorld, new Matrix4()), `${mesh.name} needs the shared skin and identity transform`);
  }
  return BONES.map((bone, i) => {
    const parent = PARENT[i];
    const pivot = new Vector3().fromArray(OFFSET, i * 3);
    const bind = new Vector3().fromArray(BIND, i * 3);
    invariant(bones[i].parent === (parent < 0 ? parts.body.parent : bones[parent]), `${bone} parent differs from rig.ts`);
    invariant(near(bones[i].matrix, new Matrix4().makeTranslation(pivot)), `${bone} bind pivot differs from rig.ts OFFSET`);
    const inverse = new Matrix4().makeScale(scale, scale, scale).setPosition(new Vector3(...offset).sub(bind));
    invariant(near(boneInverses[i], inverse), `${bone} inverse bind must account for the GLB quantization`);
    return { bone, parent: parent < 0 ? null : BONES[parent], pivotLocalM: pivot.toArray() };
  });
}

function checkGroom(g: BufferGeometry) {
  const { uv1 } = g.attributes;
  const index = g.index!, roots = new Set<string>();
  for (let i = 0; i < index.count; i++) {
    const v = index.getX(i), root = index.getX(i - i % 3);
    invariant(uv1.getX(v) === uv1.getX(root) && uv1.getY(v) === uv1.getY(root),
      `groom triangle ${Math.floor(i / 3)} crosses root UVs`);
    roots.add(`${uv1.getX(v)},${uv1.getY(v)}`);
  }
  invariant(roots.size > 1, 'groom needs distinct root UVs in TEXCOORD_1');
  return roots.size;
}

function verifyAuthoredBlinks(asset: ReturnType<typeof adultHeroParts>, minLidDropM: number) {
  const { face } = asset.parts;
  const { position } = face.geometry.attributes;
  for (const [name, side] of [['LID_blink_L', 1], ['LID_blink_R', -1]] as const) {
    const index = face.morphTargetDictionary?.[name];
    const delta = index === undefined ? undefined : face.geometry.morphAttributes.position?.[index];
    invariant(delta?.count === position.count && face.geometry.morphTargetsRelative, `Invalid authored ${name}`);
    let drop = 0;
    for (let i = 0; i < position.count; i++) {
      if (side * (position.getX(i) * asset.scale + asset.offset[0]) > 0) {
        drop = Math.max(drop, -delta.getY(i) * asset.scale);
      }
    }
    invariant(drop >= minLidDropM, `Authored ${name} drops ${drop} m, expected at least ${minLidDropM} m`);
  }
}

export async function reviewAdult(bytes: Buffer, blueprint: Blueprint) {
  validateBlueprint(blueprint);
  invariant(bytes.length <= abi.maxBytes, `Adult LOD 3 has ${bytes.length} bytes, limit ${abi.maxBytes}`);
  const { json } = readGlb(bytes);
  const manager = new LoadingManager().setURLModifier(() => { throw new Error('Embed all GLB resources'); });
  const { scene } = await new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).parseAsync(new Uint8Array(bytes).buffer, '');
  const asset = adultHeroParts(scene, bytes.length);
  const { parts } = asset, meta = scene.children[0].userData.chimpbench;
  invariant(json && typeof json === 'object' && 'extras' in json && json.extras && typeof json.extras === 'object' &&
    'rigHash' in json.extras && json.extras.rigHash === blueprint.reference.rigHash && meta.rigHash === json.extras.rigHash,
    'GLB and adult rigHash must match the reference');
  invariant(meta.family.ref?.age === 22 && meta.family.ref.sex === 'male', 'Expected the 22-year-old male reference morph');
  invariant(nonempty(meta.generator) && nonempty(meta.license), 'Declare the candidate generator and license in extras.chimpbench');
  const joints = verifyRig(asset);
  for (const [name, socket] of Object.entries(blueprint.sockets)) {
    const xyz = meta.landmarks[name];
    invariant(vector(xyz) && xyz.every((v, i) => Math.abs(v - socket.bindM[i]) < 1e-6), `${name} landmark differs from blueprint bindM`);
  }
  invariant(parts.oral.morphTargetDictionary?.AU19_tongueProtrude === 0, 'oral needs AU19_tongueProtrude at index 0');
  verifyAuthoredBlinks(asset, blueprint.reviewLimitsM.minLidDrop);
  const { body, groom } = adultHeroGeometry(scene, bytes.length);
  const cache = new WeakMap();
  for (const g of [body, groom]) packBody(g, cache);
  const counts = abi.parts.map(name => {
    const g = parts[name].geometry, { skinIndex, skinWeight, position } = g.attributes;
    const weighted = new Set<string>();
    for (let i = 0; i < position.count; i++) for (let k = 0; k < 4; k++) {
      if (skinWeight.getComponent(i, k) > 0) weighted.add(BONES[skinIndex.getComponent(i, k)]);
    }
    for (const bone of blueprint.parts[name].weightedBones) invariant(weighted.has(bone), `${name} needs skin weights on ${bone}`);
    return { name, vertices: position.count, triangles: g.index!.count / 3 };
  });
  const roots = checkGroom(groom);
  body.computeBoundingBox();
  groom.computeBoundingBox();
  const bodyBindSizeM = body.boundingBox!.getSize(new Vector3()).toArray();
  const groomedBindSizeM = body.boundingBox!.clone().union(groom.boundingBox!).getSize(new Vector3()).toArray();
  for (const [i, size] of bodyBindSizeM.entries()) {
    const expected = blueprint.reference.bodyBindSizeM[i];
    invariant(Math.abs(size - expected) <= blueprint.reviewLimitsM.maxBindSizeChange,
      `Body bind size ${'XYZ'[i]} is ${size} m, expected ${expected} ±${blueprint.reviewLimitsM.maxBindSizeChange} m`);
  }
  return {
    declared: { generator: meta.generator, license: meta.license, rigHash: meta.rigHash, morph: meta.family.ref },
    rig: {
      heroAbi: abi, rowAbi: ROW_ABI, rowTexels: ROW_TEXELS, poseSize: POSE_SIZE, expressionOrder: FACS_NAMES,
      joints, sockets: blueprint.sockets, renderScale: RENDER_SCALE, quantization: { scale: asset.scale, offset: asset.offset },
      ik: LIMBS.map(({ upper, lower, end, pole }) => ({ chain: [BONES[upper], BONES[lower], BONES[end]], pole })),
    },
    bodyBindSizeM, groomedBindSizeM, parts: counts, groomRoots: roots, poses: reviewPoses(body, groom, blueprint),
  };
}

type Report = Awaited<ReturnType<typeof reviewAdult>>;

function brief(b: Blueprint, candidate: { file: string; sha256: string }, report: Report, generatorInCheckout: boolean) {
  const { handoff, poses } = b, { feet, frames, framesPerStride, strideM, hz } = report.poses.walk;
  const mm = (v: number) => (v * 1000).toFixed(2);
  const rows = report.parts.map(({ name, vertices, triangles }) =>
    `- **${name}** · ${vertices} vertices, ${triangles} triangles. ${b.parts[name].review}`);
  const shots = Object.entries(poses).map(([clip, pose]) =>
    `- **${clip}** at ${'seconds' in pose ? pose.seconds + ' s' : pose.speedU + ' body lengths/s'}. ${pose.review}`);
  return [
    '# Adult chimp close shot', '', `Review \`${candidate.file}\` against \`${b.reference.id}\`. Visual review is pending.`,
    `The candidate SHA-256 is \`${candidate.sha256}\`.`,
    `The export credits \`${report.declared.generator}\` and declares "${report.declared.license}".`,
    `The reference was recovered in \`${b.reference.recoveredAt}\`. Its recorded generator \`${b.reference.generator}\` is ${generatorInCheckout ? 'present' : 'absent'} in this checkout.`,
    '', '## 1. Match the reference', '', handoff.reference,
    `The body measures ${report.bodyBindSizeM.map(mm).join(' × ')} mm in bind pose. With the groom it measures ${report.groomedBindSizeM.map(mm).join(' × ')} mm. Apply the ${RENDER_SCALE}× scene scale only in the renderer.`,
    `Keep the rig convention (${b.coordinates}).`,
    '', '## 2. Inspect the export', '', handoff.model,
    `Use [review.json](review.json) for the ${report.rig.joints.length} parent-relative pivots and bind-space sockets. ABI 2 allows ${abi.maxBytes} bytes, ${abi.maxVertices} solid vertices and ${abi.maxCardVertices} groom vertices.`,
    `Preserve the ${report.groomRoots} distinct groom roots when reshaping this export. Keep the eye surface on the head and the lid deltas on the face.`,
    '', ...rows, '', '## 3. Replay the movement', '', handoff.motion,
    `Use seed ${b.seed} and limb phase ${poses.walk.limbPhase}. The grounded walk sampled ${frames} frames at ${hz.toFixed(3)} strides/s with a ${mm(strideM)} mm stride.`,
    '', ...shots, '',
    ...report.poses.lidDropM.map(d => `- At ${d.blink * 100}% blink, peak downward motion was ${mm(d.left)} mm left and ${mm(d.right)} mm right.`),
    '', `For the worst drift, replay each frame at its listed time. The walk uses ${framesPerStride} samples per stride.`, '',
    '| Contact | Peak mesh clearance | Max. floor gap | Max. planted drift | Time |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...feet.map(f => {
      const gap = Math.max(Math.abs(f.minMeshYM), Math.abs(f.maxMeshYM));
      const time = f.worstDriftFrame / framesPerStride / hz;
      return `| ${f.bone} | ${mm(f.peakMeshSwingM)} mm | ${mm(gap)} mm | ${mm(f.maxMeshDriftM)} mm | ${time.toFixed(3)} s |`;
    }),
    '', '## 4. Review in WebGPU', '', handoff.finish,
    'Record the candidate hash, camera, pose, phase, capture paths and any corrections. The CPU checks omit shader displacement, lighting and blending.', '',
  ].join('\n');
}

function emit(out: string, name: string, data: string | Buffer) {
  const file = join(out, name), temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, file);
}

const usage = 'node --import tsx scripts/assets/review-chimp.ts [--candidate FILE.glb] [--blueprint FILE.json] [--out DIR]';

directRun(import.meta.url, async () => {
  const { values } = parseArgs({ options: {
    candidate: { type: 'string' }, blueprint: { type: 'string', default: blueprintFile },
    out: { type: 'string', default: 'artifacts/chimp-adult' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    process.stdout.write(`${usage}\nDefaults to the manifest adult and ${blueprintFile}. Writes brief.md and review.json under ${values.out}.\n`);
    return;
  }
  const out = values.out;
  mkdirSync(out, { recursive: true });
  const input = { blueprint: values.blueprint, candidate: values.candidate ?? ADULT_HERO_ID };
  let candidateSha256: string | null = null;
  try {
    const source = readFileSync(values.blueprint);
    const blueprint: Blueprint = JSON.parse(source.toString('utf8'));
    const reference = readJson<AssetManifest>(manifestFile).entries.find(entry => entry.id === ADULT_HERO_ID);
    invariant(reference && reference.sha256 === blueprint?.reference?.sha256, 'Reference hash must match ' + manifestFile);
    const file = join('public', reference.file);
    const original = readFileSync(file);
    invariant(original.length === reference.bytes && sha256(original) === reference.sha256, 'Restore the manifest adult before comparing candidates');
    const bytes = values.candidate === undefined ? original : readFileSync(values.candidate);
    candidateSha256 = sha256(bytes);
    const report = await reviewAdult(bytes, blueprint);
    const matchesReference = candidateSha256 === reference.sha256;
    if (matchesReference) invariant(report.declared.generator === blueprint.reference.generator,
      'Reference generator differs from the recovered GLB');
    const sources = ['src/render/creatures.ts', 'src/render/creatures/body.ts', 'src/render/creatures/rig.ts',
      'src/render/creatures/poses.ts', 'src/render/creatures/gait.ts', 'src/render/creatures/body-hero.ts',
      'src/render/creatures/hero-gltf.ts', 'src/render/webgpu/tsl-chimp.ts', 'tests/helpers/rig-fixture.ts',
      'scripts/assets/review-chimp.ts', 'scripts/assets/chimp-poses.ts'];
    const receipt = {
      schema: 'chimpbench-adult-review/v1', technical: 'pass', visualReview: 'pending',
      blueprint: { file: values.blueprint, sha256: sha256(source) },
      reference: { ...blueprint.reference, file, generatorInCheckout: existsSync(blueprint.reference.generator) },
      candidate: { file: values.candidate ?? file, bytes: bytes.length, sha256: candidateSha256, matchesReference },
      sources: Object.fromEntries(sources.map(path => [path, sha256(readFileSync(path))])),
      coordinates: blueprint.coordinates, reviewLimitsM: blueprint.reviewLimitsM, seed: blueprint.seed,
      walkInput: { speedU: blueprint.poses.walk.speedU, limbPhase: blueprint.poses.walk.limbPhase },
      scope: 'CPU skinning in unit adult metres. Grounded clips without world locks, shader displacement or frame blending.',
      ...report,
    };
    emit(out, 'brief.md', brief(blueprint, receipt.candidate, report, receipt.reference.generatorInCheckout));
    emit(out, 'review.json', jsonBytes(receipt, 2));
    process.stdout.write(`PASS ${input.candidate} · ${candidateSha256}\n${out}/brief.md\n${out}/review.json · WebGPU review pending\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    emit(out, 'brief.md', `# Adult chimp review blocked\n\nCheck \`${input.candidate}\` against \`${input.blueprint}\` and rerun the review.\n\n${reason}\n`);
    emit(out, 'review.json', jsonBytes({ schema: 'chimpbench-adult-review/v1', technical: 'fail', input, candidateSha256, reason }, 2));
    throw error;
  }
});
