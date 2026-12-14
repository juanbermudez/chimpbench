// Wave C3 verification (Node + Three r186 WGSLNodeBuilder only — ZERO Chrome launches):
//   1. WGSL NodeBuilder audit of createChimpMaterials (default + smooth + full v2 detail arrays + FACS morphs)
//      and createChimpStill (4x MSAA portrait target against stub & real E1 LightBridge): <= 6 fragment samplers,
//      0 vertex samplers, zero reserved WGSL words, zero multisampled depth mismatches, valid MIT fur/SpecAA/FACS WGSL.
//   2. MIT dark eumelanin guard-hair (`fibrePigment`, dual-lobe cuticle sheen), decoupled rain clumping/clearcoat
//      transition (`wetPelageState`), and forward Geometric Specular AA (`specularAARoughness`) math + zero-alloc checks.
//   3. 4-family v2 hero GLB + detail texture binding (`body-hero.ts`), AU26 rig-binding calibration (0.335 / 0.70),
//      seamless zero-pop tier promotion, and silent LEGACY_HERO_ID fallback.
import { installDom, stubContainer } from './helpers/dom-stub';
import assert from 'node:assert/strict';

installDom();
import { readFileSync } from 'node:fs';
import test from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import * as THREE from 'three';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  BUILTIN_MANIFEST, LEGACY_HERO_FILE, LEGACY_HERO_ID, createArtAssetManager, startAssets,
  type AssetEntry, type AssetIO, type Compression,
} from '../src/render/assets';
import {
  CHIMP_FAMILIES, CHIMP_TEXTURE_ARRAYS, FAMILY_ID, PORTRAIT_BUST_MAX_VERTICES, V2_TIER_DISSOLVE_S,
  buildMorphBank, createHeroFamilyBinder, evaluateMorphBankCPU, extractPortraitBust, familyHeroAssetId,
  parseHeroFamilyScene, selectChimpFamily, slicePortraitBustFromBody, validatePortraitBust,
} from '../src/render/creatures/body-hero';
import { buildChimpGeometry } from '../src/render/creatures/body';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, FACE_MORPH_NAMES, FD, JAW_OPEN_MAX,
  createFACS, createFaceDrive, solveChimpFACS,
} from '../src/render/creatures/face';
import {
  LOOKDEV, SPECULAR_AA_MOST, createEyeInput, createEyeSample, createFurInput, createFurLobes, createSkinSSS,
  evalEyeRefraction, evalMouthOcclusion, evalSkinSSS, evaluateFurLobes, fibrePigment, guardHairSheen,
  soilMasks, specularAARoughness, wetPelageState,
} from '../src/render/creatures/lookdev';
import { FACS_NAMES, ROW_ABI, ROW_TEXELS } from '../src/render/creatures/rig';
import { Owner, createNoiseTexture } from '../src/render/env/shared';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses, createEnvUniforms } from '../src/render/webgpu/env-passes';
import {
  BODY_ATTRIBUTES, createChimpMaterials, createChimpStill, packBody, type ChimpV2Bindings,
} from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import { portraitLight } from '../src/render/webgpu/webgpu-portrait';
import { createWorld } from '../src/simulation';
import { createShaderBuilder, interStage, reservedNames, stageBindings, vertexInputs } from './helpers/wgsl-build';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const newSpace = () => {
  for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size;
  return -1;
};
function allocated(fn: (i: number) => void, n = 200000): number {
  for (let i = 0; i < n; i++) fn(i);
  gc();
  const prof = new v8.GCProfiler(); prof.start();
  const a = newSpace();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpace(), gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}

const HERO_GLB = readFileSync(new URL('../public/models/chimp-hero-adult.glb', import.meta.url));
const COMP: Compression = { bc: false, etc2: true, astc: true };

/** Builds a minimal valid packed body mesh (with UV) for WGSL NodeBuilder tests. */
function makePackedTestMesh(verts = 12): T.Mesh {
  const g = new T.BufferGeometry();
  for (const [name, size] of BODY_ATTRIBUTES) {
    const arr = new Float32Array(verts * size);
    if (name === 'normal') for (let i = 0; i < verts; i++) arr[i * 3 + 2] = 1;
    if (name === 'aSkinWeight') for (let i = 0; i < verts; i++) arr[i * 4] = 1;
    g.setAttribute(name, new T.Float32BufferAttribute(arr, size));
  }
  g.setAttribute('uv', new T.Float32BufferAttribute(new Float32Array(verts * 2), 2));
  g.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
  g.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
  g.setAttribute('aShell', new T.InstancedBufferAttribute(new Float32Array([0.5]), 1));
  g.setAttribute('aTint', new T.InstancedBufferAttribute(new Float32Array([1, 1, 1]), 3));
  g.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  packBody(g, new WeakMap());
  return new T.Mesh(g);
}

/** Builds a synthetic ABI v2 4-family GLB scene (body + face with morphs + bust range). */
function makeSyntheticV2Scene(family: (typeof CHIMP_FAMILIES)[number], opts: {
  rowAbi?: number;
  badFacs?: boolean;
  bustVerts?: number;
  faceVerts?: number;
  bodyVerts?: number;
} = {}): THREE.Group {
  const group = new THREE.Group();
  const bodyVerts = opts.bodyVerts ?? 30;
  const faceVerts = opts.faceVerts ?? 18;
  const bustVerts = opts.bustVerts ?? 15;

  const makePart = (name: string, verts: number, partId: number) => {
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(verts * 3), nrm = new Float32Array(verts * 3);
    const uv = new Float32Array(verts * 2), si = new Uint8Array(verts * 4), sw = new Float32Array(verts * 4);
    const part = new Uint16Array(verts), fur = new Float32Array(verts), aux = new Float32Array(verts * 4);
    for (let v = 0; v < verts; v++) {
      pos[v * 3] = (v % 3 - 1) * 0.05;
      pos[v * 3 + 1] = 1.0 + Math.floor(v / 3) * 0.01;
      pos[v * 3 + 2] = 0.08;
      nrm[v * 3 + 2] = 1;
      uv[v * 2] = (v % 3) / 3;
      uv[v * 2 + 1] = v / verts;
      si[v * 4] = partId === 2 ? 4 : 2; // head or chest
      sw[v * 4] = 1;
      part[v] = partId;
      fur[v] = partId === 0 ? 0.8 : 0;
      aux[v * 4 + 2] = 0.9;
    }
    const idx: number[] = [];
    for (let v = 0; v + 2 < verts; v += 3) idx.push(v, v + 1, v + 2);
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    g.setAttribute('_part', new THREE.BufferAttribute(part, 1));
    g.setAttribute('_furlen', new THREE.BufferAttribute(fur, 1));
    g.setAttribute('_aux', new THREE.BufferAttribute(aux, 4));
    g.setIndex(idx);
    const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    mesh.name = name;
    return mesh;
  };

  const body = makePart('body', bodyVerts, 0);
  const face = makePart('face', faceVerts, 2);
  // Add 24 standard face morphs + 1 full-range 0.70 rad sculpted AU26_jawDrop target.
  const targetNames = [...FACE_MORPH_NAMES, 'AU26_jawDrop'];
  face.geometry.userData.targetNames = targetNames;
  face.geometry.morphAttributes.position = targetNames.map((name, ti) => {
    const arr = new Float32Array(faceVerts * 3);
    for (let v = 0; v < faceVerts; v++) {
      if (name === 'AU26_jawDrop') arr[v * 3 + 1] = -0.070; // 70 mm drop at full 0.70 rad sculpt
      else arr[v * 3 + 2] = 0.001 * (ti + 1);
    }
    return new THREE.BufferAttribute(arr, 3);
  });
  face.geometry.morphAttributes.normal = targetNames.map(() => {
    const arr = new Float32Array(faceVerts * 3);
    for (let v = 0; v < faceVerts; v++) arr[v * 3 + 1] = 0.05;
    return new THREE.BufferAttribute(arr, 3);
  });

  group.userData.chimpbench = {
    format: 'chimpbench-chimp-family',
    version: 2,
    boneCount: 33,
    rowAbi: opts.rowAbi ?? ROW_ABI,
    facs: opts.badFacs ? ['WRONG'] : [...FACS_NAMES],
    family: { id: FAMILY_ID[family], name: family },
    jawOpenMaxRad: AU26_SCULPT_MAX,
    ranges: { bust: { firstIndex: 0, indexCount: Math.floor(bustVerts / 3) * 3, vertexCount: bustVerts } },
  };
  group.add(body, face);
  return group;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. WGSL NodeBuilder verification (ZERO Chrome launches)

test('WGSL NodeBuilder: createChimpMaterials, v2 detail+morph variants, and 4x MSAA portrait stay <= 6 samplers with valid WGSL', (t) => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const prev = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.55 },
    uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) },
    uExposure: { value: 1 },
    uSkyBounce: { value: 0.4 },
  };
  const xray = {
    uOpacity: { value: 0.5 }, uViewport: { value: new T.Vector2(1440, 900) }, uBias: { value: 0.05 },
    uLine: { value: new T.Color(0x111111) }, uFillK: { value: 0.8 }, uLens: { value: new T.Vector4(0, 0, 1, 0) }, uLensAspect: { value: 1 },
  };

  const mesh = makePackedTestMesh(12);
  owner.own(mesh.geometry);
  const linArr = (layers: number) => {
    const tex = owner.own(new T.DataArrayTexture(new Uint8Array(4 * 4 * 4 * layers), 4, 4, layers));
    tex.format = T.RGBAFormat; tex.type = T.UnsignedByteType;
    tex.magFilter = T.LinearFilter; tex.minFilter = T.LinearMipmapLinearFilter; tex.generateMipmaps = true;
    return tex;
  };
  const diffusion = owner.own(new T.DataTexture(new Uint8Array(128 * 64 * 4), 128, 64, T.RGBAFormat, T.UnsignedByteType));
  diffusion.magFilter = diffusion.minFilter = T.NearestFilter; diffusion.generateMipmaps = false;

  const targetNames = [...FACE_MORPH_NAMES, 'AU26_jawDrop'];
  const bank = buildMorphBank(targetNames.map(() => new Float32Array(12 * 3)), targetNames.map(() => new Float32Array(12 * 3)), targetNames, 12);
  const v2: ChimpV2Bindings = {
    albedo: linArr(2), normal: linArr(1), material: linArr(3), flow: linArr(2), diffusion,
    morphPos: bank.posTexture as unknown as T.DataArrayTexture,
    morphNrm: bank.nrmTexture as unknown as T.DataArrayTexture,
    morphCount: bank.targetCount,
    au26MorphLayer: bank.binding.au26Index,
    tierMix: { value: 1 },
  };

  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const world = createWorld(48);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(45, 1, 0.1, 100);
  const noise = owner.own(createNoiseTexture(51));
  const envU = createEnvUniforms(noise, noise);
  const real = owner.own(createEnvPasses({ scene, uniforms: envU, world, field: null, container: stubContainer() }));

  const sb = createShaderBuilder();
  const buildVariant = (name: string, mat: T.Material, portraitTarget = false) => {
    let prevRt: T.RenderTarget | null = null;
    const prevMrt = sb.renderer.getMRT();
    let pt: T.RenderTarget | null = null;
    if (portraitTarget) {
      prevRt = sb.renderer.getRenderTarget();
      pt = new T.RenderTarget(176, 176, { type: T.HalfFloatType, samples: 4, depthBuffer: true });
      pt.texture.name = 'output';
      sb.renderer.setRenderTarget(pt);
      sb.renderer.setMRT(null);
    }
    const shader = sb.build(mesh, scene, camera, mat);
    if (pt) { sb.renderer.setRenderTarget(prevRt); sb.renderer.setMRT(prevMrt); pt.dispose(); }
    const vb = stageBindings(shader.vertex), fb = stageBindings(shader.fragment);
    const res = reservedNames(shader.vertex + shader.fragment);
    assert.deepEqual(res, [], `${name}: reserved WGSL identifiers found: ${res.join(', ')}`);
    assert.doesNotMatch(shader.vertex + shader.fragment, /struct\s+\w+\s*\{\s*\}/, `${name}: empty WGSL struct`);
    assert.equal(vb.samplers, 0, `${name}: vertex samplers must be 0 (got ${vb.samplers})`);
    assert.ok(fb.samplers <= 6, `${name}: fragment samplers ${fb.samplers} exceeds budget 6`);
    assert.ok(vb.textures <= 16 && fb.textures <= 16, `${name}: textures V=${vb.textures} F=${fb.textures} exceeds 16`);
    assert.ok(interStage(shader.fragment) <= 15, `${name}: inter-stage varyings ${interStage(shader.fragment)} > 15`);
    assert.ok(vertexInputs(shader.vertex) <= 16, `${name}: vertex inputs ${vertexInputs(shader.vertex)} > 16`);
    if (portraitTarget) {
      assert.doesNotMatch(shader.fragment, /texture_depth_multisampled_2d/, `${name}: portrait shadow depth must stay single-sample`);
    }
    t.diagnostic(`${name}: V(samplers=${vb.samplers}, textures=${vb.textures}) F(samplers=${fb.samplers}, textures=${fb.textures}) inter=${interStage(shader.fragment)}`);
    return { shader, vb, fb };
  };

  const mStub = owner.own(createChimpMaterials(rows, prev, stub.light, look, xray, false));
  const mReal = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, false));
  const mSmoothReal = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, true));
  const mV2Stub = owner.own(createChimpMaterials(rows, prev, stub.light, look, xray, false, v2));
  const mV2Real = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, false, v2));
  const stillStub = owner.own(createChimpStill(rows, portraitLight(stub.light), look));
  const stillReal = owner.own(createChimpStill(rows, portraitLight(real.light), look));
  const stillV2Real = owner.own(createChimpStill(rows, portraitLight(real.light), look, v2));

  const bodyStub = buildVariant('chimp-body (stub)', mStub.body);
  const shellStub = buildVariant('chimp-shell (stub)', mStub.shell);
  buildVariant('chimp-shadow (stub)', mStub.shadow);
  buildVariant('chimp-xray (stub)', mStub.xrayFill);
  buildVariant('chimp-xray-outline (stub)', mStub.xrayLine);
  const bodyReal = buildVariant('chimp-body (real E1)', mReal.body);
  const shellReal = buildVariant('chimp-shell (real E1)', mReal.shell);
  buildVariant('chimp-body:smooth (real E1)', mSmoothReal.body);
  const v2Stub = buildVariant('chimp-body-v2+morph (stub)', mV2Stub.body);
  const v2Real = buildVariant('chimp-body-v2+morph (real E1)', mV2Real.body);
  const pStub = buildVariant('chimp-still (stub 4xMSAA)', stillStub, true);
  const pReal = buildVariant('chimp-still (real E1 4xMSAA)', stillReal, true);
  const pV2Real = buildVariant('chimp-still-v2 (real E1 4xMSAA)', stillV2Real, true);

  // Exact sampler discipline: 0 chimp samplers on default body/shell/still; <= 4 on full v2 4-array detail binding.
  assert.equal(bodyReal.fb.samplers, 0, 'default body under real E1 bridge uses 0 fragment samplers');
  assert.equal(shellReal.fb.samplers, 0, 'default shell under real E1 bridge uses 0 fragment samplers');
  assert.equal(pReal.fb.samplers, 0, 'default portrait still under real E1 bridge uses 0 fragment samplers');
  assert.equal(bodyStub.fb.samplers, 1, 'default body under stub bridge adds 0 samplers beyond stub shadow');
  assert.equal(shellStub.fb.samplers, 1, 'default shell under stub bridge adds 0 samplers beyond stub shadow');
  assert.equal(pStub.fb.samplers, 1, 'default portrait still under stub bridge adds 0 samplers beyond stub shadow');
  assert.equal(v2Real.fb.samplers, 4, 'v2 body with all 4 linear detail arrays + load-only diffusion + load-only morphs uses 4 samplers');
  assert.equal(v2Stub.fb.samplers, 5, 'v2 body under stub bridge stays at 5 <= 6 samplers');
  assert.equal(pV2Real.fb.samplers, 4, 'v2 portrait still under real E1 bridge uses 4 <= 6 samplers');

  // Verify MIT guard-hair, wet-coat, Specular AA, and AU26 morph WGSL symbols are actually emitted.
  for (const sym of [
    'fn chimpFibrePigment', 'fn chimpSpecularAA', 'fn chimpNormalVariance',
    'LD_SPECULAR_AA_MOST', 'LD_GUARD_HAIR_CUTICLE_SHIFT', 'LD_GUARD_HAIR_SECONDARY_GLINT',
    'LD_GUARD_HAIR_CLUMP_END', 'LD_GUARD_HAIR_SHEEN_START', 'LD_GUARD_HAIR_LOFT_COMPRESS',
    'LD_GUARD_HAIR_FILM_DARKEN', 'LD_GUARD_HAIR_BETA_DRY', 'LD_GUARD_HAIR_BETA_WET',
    'LD_GUARD_HAIR_WET_FRESNEL_F0', 'LD_GUARD_HAIR_WET_FRESNEL_POW',
  ]) {
    assert.ok(bodyReal.shader.fragment.includes(sym) || bodyReal.shader.vertex.includes(sym), `missing WGSL symbol ${sym}`);
  }
  for (const sym of ['fn chimpApplyMorph', 'fn chimpFacsCorrectives', 'fn chimpAU26Weight', `CHIMP_AU26_RIG_SCALE: f32 = ${AU26_RIG_SCALE.toFixed(5)}`]) {
    assert.ok(v2Real.shader.vertex.includes(sym), `v2 morph vertex shader missing ${sym}`);
  }
  assert.ok(v2Real.shader.fragment.includes('fn chimpRow'), 'v2 detail fragment shader reads ROW.P13.w dynamically for 4-family array layer');
  assert.match(v2Real.shader.fragment, /textureSample\([^)]+,\s*i32\(/, 'v2 4-family detail array samples use dynamic integer family layer');

  bank.dispose(); sb.dispose(); owner.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// 2. MIT Guard-Hair, Wet-Coat Transition & Forward Specular AA Invariants + Zero-Alloc Verification

test('MIT dark eumelanin guard-hair: Chiang fibrePigment, dual-lobe shifted cuticle sheen, and decoupled wet transition', () => {
  const sigDark = new Float64Array(3), sigLight = new Float64Array(3);
  fibrePigment(0.02, 0.015, 0.01, LOOKDEV.guardHair.betaDry, sigDark);
  fibrePigment(0.25, 0.18, 0.12, LOOKDEV.guardHair.betaDry, sigLight);
  for (let c = 0; c < 3; c++) {
    assert.ok(Number.isFinite(sigDark[c]) && sigDark[c] > 0, `sigma[${c}] finite positive`);
    assert.ok(sigDark[c] > sigLight[c], `darker eumelanin absorbs more than lighter tan on channel ${c}`);
  }
  assert.ok(sigDark[2] > sigDark[0], 'warm dark eumelanin absorbs blue more strongly than red');

  // Exact Chiang polynomial cross-check.
  const b = 0.28, k = 5.969 - 0.215 * b + 2.532 * b * b - 10.73 * b ** 3 + 5.574 * b ** 4;
  assert.ok(Math.abs(sigDark[0] - (Math.log(0.02) / k) ** 2) < 1e-12);

  // Dual-lobe shifted cuticle sheen: r = dot(H, T) + 0.04 peaks at H·T = -0.04; sharp 0.053 glint < broad lobe.
  const peak = new Float64Array(2), off = new Float64Array(2), wetOff = new Float64Array(2);
  guardHairSheen(-0.04, LOOKDEV.guardHair.betaDry, peak);
  assert.ok(Math.abs(peak[0] - 1) < 1e-12 && Math.abs(peak[1] - 1) < 1e-12, 'both cuticle lobes peak at H·T = -0.04');
  guardHairSheen(0.06, LOOKDEV.guardHair.betaDry, off); // r = 0.10
  guardHairSheen(0.06, LOOKDEV.guardHair.betaWet, wetOff);
  assert.ok(off[1] < off[0], 'sharp 0.053 secondary glint falls off faster than broad cuticle lobe');
  assert.ok(wetOff[0] < off[0], 'wet longitudinal betaWet (0.095) is tighter than betaDry (0.28)');

  // Decoupled wet pelage transition: clumpAmt (0..0.90) leads sheenAmt (0.10..1.0), 16% loft compression, 1-0.63*film.
  const dry = new Float64Array(6), mist = new Float64Array(6), soaked = new Float64Array(6), grazing = new Float64Array(6);
  wetPelageState(0, 0.7, dry);
  assert.deepEqual([...dry], [0, 0, 1, 1, 0.28, 0], 'dry pelage is exactly neutral');

  wetPelageState(0.08, 0.7, mist);
  assert.ok(mist[0] > 0, 'clumping begins below wet=0.10');
  assert.equal(mist[1], 0, 'clearcoat sheen has not started yet at wet=0.08');
  assert.equal(mist[3], 1, 'no film darkening before sheenStart=0.10');

  wetPelageState(1, 1, soaked);
  assert.ok(Math.abs(soaked[0] - 1) < 1e-12 && Math.abs(soaked[1] - 1) < 1e-12);
  assert.ok(Math.abs(soaked[2] - 0.84) < 1e-12, '16% loft compression at wet=1');
  assert.ok(Math.abs(soaked[3] - 0.37) < 1e-12, '1 - 0.63 * film albedo darkening at wet=1');
  assert.ok(Math.abs(soaked[4] - 0.095) < 1e-12, 'betaWet = 0.095 at wet=1');
  assert.ok(Math.abs(soaked[5] - 0.035) < 1e-12, 'head-on Fresnel base = 0.035');

  wetPelageState(1, 0, grazing);
  assert.ok(Math.abs(grazing[5] - 1.0) < 1e-12, 'grazing Fresnel approaches 1.0 at N·V = 0');
});

test('Forward Geometric Specular AA: identity on flat normals, clamps at SPECULAR_AA_MOST=0.18, stabilizes glossy surfaces', () => {
  assert.equal(SPECULAR_AA_MOST, 0.18);
  for (const r of [0.095, 0.16, 0.36, 0.58, 0.86]) {
    assert.ok(Math.abs(specularAARoughness(r, 0) - r) < 1e-12, `identity at 0 variance for r=${r}`);
    assert.ok(Math.abs(specularAARoughness(r, 1.0, 0) - r) < 1e-12, `silhouette gate 0 restores identity for r=${r}`);
  }
  const corneaFlat = specularAARoughness(0.16, 0);
  const corneaCurved = specularAARoughness(0.16, 0.04);
  const corneaCap = specularAARoughness(0.16, 100);
  assert.ok(corneaCurved > corneaFlat && corneaCap >= corneaCurved && corneaCap <= 1);
  assert.ok(Math.abs(corneaCap - Math.sqrt(Math.sqrt(0.16 ** 4 + 0.18))) < 1e-12, 'exact SPECULAR_AA_MOST=0.18 cap on alpha^4');
  // Rough matte fur (0.86) is barely shifted even at cap.
  assert.ok(specularAARoughness(0.86, 100) - 0.86 < 0.07, 'does not wash out rough diffuse fur');
});

test('Zero per-frame JS heap allocations in lookdev.ts (MIT fur, wet pelage, Specular AA, skin, eye, mouth)', () => {
  const sig = new Float64Array(3), sh = new Float64Array(2), wp = new Float64Array(6), sm = new Float64Array(2);
  const fi = createFurInput(), fl = createFurLobes(), sk = createSkinSSS(), ei = createEyeInput(), es = createEyeSample();
  const checks: [string, (i: number) => void][] = [
    ['fibrePigment', i => { const t = (i & 255) / 255; fibrePigment(0.03 + 0.1 * t, 0.02 + 0.08 * t, 0.01 + 0.05 * t, 0.095 + 0.185 * t, sig); }],
    ['guardHairSheen', i => { const t = (i & 255) / 255; guardHairSheen(-0.5 + t, 0.095 + 0.185 * t, sh); }],
    ['wetPelageState', i => { const t = (i & 255) / 255; wetPelageState(t, 1 - t * 0.8, wp); }],
    ['specularAARoughness', i => { const t = (i & 255) / 255; specularAARoughness(0.16 + 0.5 * t, t * 0.25, 1 - t * 0.1); }],
    ['evaluateFurLobes', i => { const t = (i & 255) / 255; fi.wet = t; evaluateFurLobes(fi, fl); }],
    ['soilMasks', i => { const t = (i & 255) / 255; soilMasks(t * 1.2, 0.3, t, t, 1.5, sm); }],
    ['evalSkinSSS', i => { const t = (i & 255) / 255; evalSkinSSS(-0.5 + 1.5 * t, 40, 0.003, sk); }],
    ['evalEyeRefraction', i => { const t = (i & 255) / 255; ei.px = t * 0.5; ei.vx = t * 0.3; ei.vz = Math.sqrt(1 - ei.vx * ei.vx); evalEyeRefraction(ei, es); }],
    ['evalMouthOcclusion', i => { const t = (i & 255) / 255; evalMouthOcclusion(t, t * 0.5, 0.5); }],
  ];
  for (const [name, fn] of checks) {
    const bytes = allocated(fn);
    assert.ok(bytes < 16 * 1024, `lookdev.${name} allocated ${bytes} B over 200,000 warm calls`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 3. 4-Family V2 Hero Binding, AU26 Calibration, Bust Extraction & Silent LEGACY_HERO_ID Fallback

test('4-family selection, ABI v2 parsing with morph bank + AU26 0.335/0.70 calibration, and <6k bust extraction', () => {
  assert.equal(selectChimpFamily(1.5, 'male'), 'infant');
  assert.equal(selectChimpFamily(3.9, 'female'), 'infant');
  assert.equal(selectChimpFamily(4.0, 'female'), 'juvenile');
  assert.equal(selectChimpFamily(10.9, 'male'), 'juvenile');
  assert.equal(selectChimpFamily(11.0, 'female'), 'adult-female');
  assert.equal(selectChimpFamily(22.0, 'male'), 'adult-male');

  const scene = makeSyntheticV2Scene('adult-female');
  const parsed = parseHeroFamilyScene(scene, 'adult-female', familyHeroAssetId('adult-female'), 420_000);
  if (parsed.kind !== 'v2' || !parsed.morphs || !parsed.bust) {
    assert.fail('expected v2 hero asset with morph bank and portrait bust');
  }
  assert.equal(parsed.family, 'adult-female');
  assert.equal(parsed.familyId, 1);
  assert.equal(parsed.morphs.targetCount, FACE_MORPH_NAMES.length + 1);
  assert.equal(parsed.morphs.binding.au26Index, FACE_MORPH_NAMES.length);
  assert.ok(Math.abs(parsed.morphs.binding.au26Scale - JAW_OPEN_MAX / AU26_SCULPT_MAX) < 1e-12, 'AU26 bound at 0.335 / 0.70');
  assert.equal(validatePortraitBust(parsed.bust).length, 0, 'valid <6,000-vertex bust extracted');
  assert.ok(parsed.bust.getAttribute('position').count <= PORTRAIT_BUST_MAX_VERTICES);

  // Verify CPU morph evaluation scales sculpted 70 mm jaw drop to 33.5 mm (0.335 / 0.70) without touching clips.
  const d = createFaceDrive(), w = createFACS();
  d[FD.mouth] = 1.0; // full clip jaw drop -> w[22] = 1.0 -> bound morph weight = 0.335 / 0.70 ≈ 0.47857
  solveChimpFACS(d, w);
  const faceGeo = parsed.parts.face!;
  const basePos = new Float32Array(faceGeo.getAttribute('position').array as Float32Array);
  const baseNrm = new Float32Array(faceGeo.getAttribute('normal').array as Float32Array);
  const outPos = new Float32Array(basePos.length), outNrm = new Float32Array(baseNrm.length);
  const scratchW = new Float32Array(parsed.morphs.targetCount);
  evaluateMorphBankCPU(parsed.morphs, w, 0, basePos, baseNrm, scratchW, outPos, outNrm);
  assert.ok(Math.abs(scratchW[parsed.morphs.binding.au26Index] - AU26_RIG_SCALE) < 1e-6);
  const dropY = basePos[1] - outPos[1];
  assert.ok(Math.abs(dropY - 0.070 * AU26_RIG_SCALE) < 1e-6, `jaw drop ${dropY} matches 0.070 * (0.335 / 0.70)`);

  // Invalid v2 ABI is rejected cleanly.
  assert.throws(() => parseHeroFamilyScene(makeSyntheticV2Scene('adult-male', { rowAbi: 1 }), 'adult-male', 'chimp/adult-male/lod3'), /rowAbi/);
  assert.throws(() => parseHeroFamilyScene(makeSyntheticV2Scene('adult-male', { badFacs: true }), 'adult-male', 'chimp/adult-male/lod3'), /FACS_NAMES/);
  assert.equal(extractPortraitBust(parsed.parts.body!, { firstIndex: 0, indexCount: 18, vertexCount: PORTRAIT_BUST_MAX_VERTICES + 1 }), null, 'oversized bust rejected silently');

  // Procedural LOD0 bust slicer stays strictly under 6,000 vertices.
  const lod0 = buildChimpGeometry(0.015).geometry;
  const sliced = slicePortraitBustFromBody(lod0);
  if (!sliced) assert.fail('sliced portrait bust expected from LOD0');
  assert.ok(sliced.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES && validatePortraitBust(sliced).length === 0);
  lod0.dispose(); sliced.dispose(); parsed.dispose();
});

test('createHeroFamilyBinder: silent LEGACY_HERO_ID fallback when v2 absent, seamless zero-pop promotion when v2 present', async () => {
  const makeEnv = (entries: readonly AssetEntry[], scenes: Record<string, THREE.Object3D> = {}) => {
    const requestedUrls: string[] = [];
    const io: AssetIO = {
      now: () => performance.now(),
      async load(url) {
        requestedUrls.push(url);
        if (url.endsWith(LEGACY_HERO_FILE)) return HERO_GLB.buffer.slice(HERO_GLB.byteOffset, HERO_GLB.byteOffset + HERO_GLB.byteLength) as ArrayBuffer;
        const match = Object.keys(scenes).find(k => url.endsWith(k));
        if (match) return new TextEncoder().encode(match).buffer as ArrayBuffer;
        throw new Error(`HTTP 404 ${url}`);
      },
      async decode(kind, bytes) {
        if (kind === 'glb') {
          const text = new TextDecoder().decode(bytes.slice(0, 64));
          if (scenes[text]) return { scene: scenes[text], byteLength: 400_000 };
          return Object.assign(await new GLTFLoader().parseAsync(bytes, ''), { byteLength: bytes.byteLength });
        }
        return new THREE.DataArrayTexture(new Uint8Array(16), 2, 2, 1);
      },
      gpuBytes: () => 0, upload() {}, discard() {},
    };
    const assets = createArtAssetManager(null, {}, COMP, null, { io, builtin: { ...BUILTIN_MANIFEST, entries }, root: '/' });
    return { assets, requestedUrls };
  };

  // Case A: Wave 1 manifest (no v2 files) -> silent fallback to LEGACY_HERO_ID, zero spurious v2 texture fetches.
  {
    const { assets, requestedUrls } = makeEnv(BUILTIN_MANIFEST.entries);
    const binder = createHeroFamilyBinder({ assets, compression: COMP });
    binder.requestFamily('adult-male');
    startAssets(assets);
    for (let i = 0; i < 60 && !binder.hasPending('adult-male'); i++) { assets.pump(2); await new Promise(r => setTimeout(r, 5)); }
    assert.ok(binder.hasPending('adult-male'), 'legacy v1 hero queued silently');
    assert.equal(binder.promote('adult-male', true), false, 'does not promote while hero transition is busy');
    assert.equal(binder.active('adult-male'), null);
    assert.equal(binder.promote('adult-male', false), true, 'promotes cleanly when not busy');
    assert.equal(binder.active('adult-male')?.kind, 'v1');
    assert.equal(binder.active('adult-male')?.id, LEGACY_HERO_ID);
    assert.equal(binder.tierMix.value, 0, 'dissolve starts at 0');
    binder.step(V2_TIER_DISSOLVE_S * 0.5);
    assert.ok(binder.tierMix.value > 0.4 && binder.tierMix.value < 0.6, 'smooth midpoint dissolve');
    binder.step(V2_TIER_DISSOLVE_S);
    assert.equal(binder.tierMix.value, 1, 'dissolve settles at 1');
    assert.equal(binder.portraitBust('adult-male'), null, 'no bust on v1 -> portrait falls back silently to hero mesh');
    assert.equal(binder.textures().readyCount, 0, 'no spurious v2 textures requested');
    assert.ok(requestedUrls.every(u => !u.includes(CHIMP_TEXTURE_ARRAYS.albedo)));
    binder.dispose(); assets.dispose();
  }

  // Case B: v2 family pack present (adult-male + juvenile) -> exact v2 family loads, adult-female falls back to v2 adult-male.
  {
    const maleFile = 'models/chimp/adult-male-lod3.glb';
    const juvFile = 'models/chimp/juvenile-lod3.glb';
    const maleEntry: AssetEntry = { id: familyHeroAssetId('adult-male'), kind: 'glb', tier: 1, bytes: new TextEncoder().encode(maleFile).byteLength, sha256: 'a'.repeat(64), file: maleFile, owner: 'char', group: 'chimp/adult-male' };
    const juvEntry: AssetEntry = { id: familyHeroAssetId('juvenile'), kind: 'glb', tier: 2, bytes: new TextEncoder().encode(juvFile).byteLength, sha256: 'b'.repeat(64), file: juvFile, owner: 'char', group: 'chimp/juvenile' };
    const { assets } = makeEnv([maleEntry, juvEntry, ...BUILTIN_MANIFEST.entries], {
      [maleFile]: makeSyntheticV2Scene('adult-male'),
      [juvFile]: makeSyntheticV2Scene('juvenile'),
    });
    const binder = createHeroFamilyBinder({ assets, compression: COMP });
    binder.requestFamily('juvenile');
    binder.requestFamily('adult-female'); // absent in manifest -> falls back to v2 adult-male via heroV2Entry!
    startAssets(assets);
    for (let i = 0; i < 80 && (!binder.hasPending('juvenile') || !binder.hasPending('adult-female')); i++) {
      assets.pump(2); await new Promise(r => setTimeout(r, 5));
    }
    assert.equal(binder.promote('juvenile', false), true);
    assert.equal(binder.promote('adult-female', false), true);
    assert.equal(binder.active('juvenile')?.kind, 'v2');
    assert.equal(binder.active('juvenile')?.family, 'juvenile');
    assert.equal(binder.active('adult-female')?.kind, 'v2');
    assert.equal(binder.active('adult-female')?.family, 'adult-male', 'missing family falls back to v2 adult-male before v1');
    assert.ok(binder.portraitBust('juvenile'), 'v2 portrait bust ready under 6,000 vertices');
    binder.dispose(); assets.dispose();
  }
});
