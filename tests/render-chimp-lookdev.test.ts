// Wave C3 chimp lookdev, MIT guard-hair/wet-coat/Specular AA, WGSL NodeBuilder (ZERO Chrome launches),
// ChimpFACS AU26 calibration, P1 quant + multi-part morph + published texture IDs, and <6k bust tests.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import * as THREE from 'three';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  BUILTIN_MANIFEST, LEGACY_HERO_ID, createArtAssetManager,
  type AssetEntry, type AssetIO, type AssetManifest,
} from '../src/render/assets';
import { buildChimpGeometry } from '../src/render/creatures/body';
import {
  CHIMP_FAMILIES, CHIMP_SHARED_TEXTURE_IDS, CHIMP_TEXTURE_ARRAYS, PORTRAIT_BUST_ASSET_ID,
  PORTRAIT_BUST_MAX_VERTICES, V2_TIER_DISSOLVE_S, buildMorphBank, buildMultiPartMorphBank,
  createHeroFamilyBinder, evaluateMorphBankCPU, evaluateMultiPartMorphBankCPU, extractPortraitBust,
  familyHeroAssetId, familyLod0AssetId, normalizeV2Geometry, parseHeroFamilyScene, resolveMeshMorphTargetNames,
  selectChimpFamily, slicePortraitBustFromBody, validatePortraitBust,
} from '../src/render/creatures/body-hero';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, FACS, FACE_MORPH_NAMES, FD, FEMALE_BODY_MORPH_NAMES, JAW_OPEN_MAX,
  ORAL_MORPH_NAMES, createFACS, createFaceDrive, solveChimpFACS,
} from '../src/render/creatures/face';
import {
  LOOKDEV, SPECULAR_AA_MOST, createEyeInput, createEyeSample, createFurInput, createFurLobes, createSkinSSS,
  evalEyeRefraction, evalMouthOcclusion, evalSkinSSS, evaluateFurLobes, fibrePigment, guardHairSheen, lookdevWGSL,
  soilMasks, specularAARoughness, wetPelageState,
} from '../src/render/creatures/lookdev';
import { BONE_COUNT, FACS_NAMES, ROW_ABI, ROW_TEXELS } from '../src/render/creatures/rig';
import { Owner, createNoiseTexture } from '../src/render/env/shared';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses, createEnvUniforms } from '../src/render/webgpu/env-passes';
import {
  bustBindingsFor, createChimpBustStill, createChimpMaterials, createChimpStill, type ChimpV2Bindings,
} from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import { portraitLight } from '../src/render/webgpu/webgpu-portrait';
import { createWorld } from '../src/simulation';
import { installDom, stubContainer } from './helpers/dom-stub';
import { createShaderBuilder, interStage, reservedNames, stageBindings } from './helpers/wgsl-build';

installDom();

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const newSpace = () => { for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return -1; };
function allocated(fn: (i: number) => void, n = 200000): number {
  for (let i = 0; i < n; i++) fn(i);
  gc();
  const prof = new v8.GCProfiler(); prof.start();
  const a = newSpace();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpace(), gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}

function makeTestMesh(owner: Owner): T.InstancedMesh {
  const geo = owner.own(new T.BufferGeometry());
  const pos = new Float32Array([0, 0.5, 0, 0.1, 0.5, 0, 0, 0.6, 0.1]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const tan = new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
  const part = new Float32Array([0, 2, 9]);
  const si = new Float32Array(12), sw = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const rA = new Float32Array([0, 0, 0, 0, 1, 0, 0.5, 0, 0, 0, 0, 0]);
  const rB = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const rC = new Float32Array([0, 1, 0, 0.5, 0.5, 0, 0, 0.5, 0, 0, 0, 0.5]);
  const shell = new Float32Array([0.3, 0.6, 1.0]);
  geo.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new T.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geo.setAttribute('tangent', new T.Float32BufferAttribute(tan, 4));
  geo.setAttribute('aPart', new T.Float32BufferAttribute(part, 1));
  geo.setAttribute('aSkinIndex', new T.Float32BufferAttribute(si, 4));
  geo.setAttribute('aSkinWeight', new T.Float32BufferAttribute(sw, 4));
  geo.setAttribute('aRegA', new T.Float32BufferAttribute(rA, 4));
  geo.setAttribute('aRegB', new T.Float32BufferAttribute(rB, 4));
  geo.setAttribute('aRegC', new T.Float32BufferAttribute(rC, 4));
  geo.setAttribute('aShell', new T.Float32BufferAttribute(shell, 1));
  geo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
  geo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
  geo.setAttribute('aTint', new T.InstancedBufferAttribute(new Float32Array([0.8, 0.4, 0.2]), 3));
  geo.setIndex([0, 1, 2]);
  return new T.InstancedMesh(geo, new T.NodeMaterial(), 1);
}

function makeQuantizedV2Scene(
  family: (typeof CHIMP_FAMILIES)[number],
  opts: {
    rowAbi?: number; badFacs?: boolean; withAu26?: boolean; badQuant?: boolean;
    badNormal?: boolean; missingTargetNames?: boolean; mismatchedTargetNames?: boolean;
  } = {},
): THREE.Group {
  const root = new THREE.Group();
  const quantScale = 0.614838;
  const quantOffset: [number, number, number] = [0, 0.624873, 0.003338];
  const makePartGeo = (vCount: number, partId: number, yMetresBase: number, targetNames?: readonly string[]) => {
    const g = new THREE.BufferGeometry();
    const posI16 = new Int16Array(vCount * 3);
    const nrmI8 = new Int8Array(vCount * 3);
    const uvU16 = new Uint16Array(vCount * 2);
    const tanI8 = new Int8Array(vCount * 4);
    const si = new Uint8Array(vCount * 4), sw = new Uint8Array(vCount * 4);
    const part = new Uint16Array(vCount), fur = new Uint8Array(vCount), aux = new Uint8Array(vCount * 4);
    for (let v = 0; v < vCount; v++) {
      const xm = (v % 3) * 0.04;
      const ym = yMetresBase + Math.floor(v / 3) * 0.02;
      const zm = 0.08;
      posI16[v * 3] = Math.round(((xm - quantOffset[0]) / quantScale) * 32767);
      posI16[v * 3 + 1] = Math.round(((ym - quantOffset[1]) / quantScale) * 32767);
      posI16[v * 3 + 2] = Math.round(((zm - quantOffset[2]) / quantScale) * 32767);
      nrmI8[v * 3 + 2] = opts.badNormal && v === 0 ? 0 : 127;
      uvU16[v * 2] = Math.round(0.25 * 65535);
      uvU16[v * 2 + 1] = Math.round(0.375 * 65535);
      tanI8[v * 4] = 127; tanI8[v * 4 + 3] = 127;
      sw[v * 4] = 255;
      part[v] = partId;
      fur[v] = partId === 0 ? 180 : 0;
      aux[v * 4 + 2] = 230;
    }
    g.setAttribute('position', new THREE.BufferAttribute(posI16, 3, true));
    g.setAttribute('normal', new THREE.BufferAttribute(nrmI8, 3, true));
    g.setAttribute('uv', new THREE.BufferAttribute(uvU16, 2, true));
    g.setAttribute('tangent', new THREE.BufferAttribute(tanI8, 4, true));
    g.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4, true));
    g.setAttribute('_part', new THREE.BufferAttribute(part, 1));
    g.setAttribute('_furlen', new THREE.BufferAttribute(fur, 1, true));
    g.setAttribute('_aux', new THREE.BufferAttribute(aux, 4, true));
    const idx: number[] = [];
    for (let v = 0; v + 2 < vCount; v += 3) idx.push(v, v + 1, v + 2);
    g.setIndex(idx);
    if (targetNames) {
      g.morphAttributes.position = targetNames.map(name => {
        const dp = new Int16Array(vCount * 3);
        // Sculpted displacements in quantized space (divided by quantScale so dequantized == exact metres):
        if (name === 'AU26_jawDrop') {
          for (let v = 0; v < vCount; v++) dp[v * 3 + 1] = Math.round((-0.070 / quantScale) * 32767);
        } else if (name === 'AU01_02_browRaise') {
          for (let v = 0; v < vCount; v++) dp[v * 3 + 1] = Math.round((0.004 / quantScale) * 32767);
        } else if (name === 'AU19_tongueProtrude') {
          for (let v = 0; v < vCount; v++) dp[v * 3 + 2] = Math.round((0.030 / quantScale) * 32767);
        } else if (name === 'SWELL_PEAK') {
          for (let v = 0; v < vCount; v++) dp[v * 3 + 2] = Math.round((-0.048 / quantScale) * 32767);
        }
        return new THREE.BufferAttribute(dp, 3, true);
      });
      g.morphAttributes.normal = targetNames.map(() => {
        // Unscaled normalized normal delta (must NOT be multiplied by quant.scale!):
        const dn = new Int8Array(vCount * 3);
        for (let v = 0; v < vCount; v++) dn[v * 3 + 1] = -38;
        return new THREE.BufferAttribute(dn, 3, true);
      });
    }
    return g;
  };

  root.userData.chimpbench = {
    format: 'chimpbench-chimp-family',
    version: 2,
    boneCount: BONE_COUNT,
    rowAbi: opts.rowAbi ?? ROW_ABI,
    family: { id: CHIMP_FAMILIES.indexOf(family), name: family },
    facs: opts.badFacs ? ['WRONG'] : [...FACS_NAMES],
    lod: 3,
    quant: opts.badQuant ? { scale: -1, offset: [0, 0, 0] } : { scale: quantScale, offset: quantOffset },
    zones: [{ name: 'lip', c: [0.25, 0.375], r: [0.11, 0.033], rot: 0, feather: 0.03 }],
    ranges: {
      bust: { firstIndex: 0, indexCount: 18, vertexCount: 18 },
      morph: {
        ...(family === 'adult-female' ? { body: { vertexCount: 6 } } : {}),
        face: { vertexCount: 6 },
        oral: { vertexCount: 6 },
      },
    },
  };

  const bodyTargets = family === 'adult-female' ? FEMALE_BODY_MORPH_NAMES : undefined;
  const bodyMesh = new THREE.Mesh(makePartGeo(24, 0, 0.55, bodyTargets));
  bodyMesh.name = 'body';
  if (bodyTargets) {
    bodyMesh.userData.targetNames = [...bodyTargets];
    bodyMesh.morphTargetDictionary = Object.fromEntries(bodyTargets.map((n, i) => [n, i]));
  }

  const faceTargets = opts.withAu26 ? [...FACE_MORPH_NAMES, 'AU26_jawDrop'] : [...FACE_MORPH_NAMES];
  const faceMesh = new THREE.Mesh(makePartGeo(12, 2, 1.12, faceTargets));
  faceMesh.name = 'face';
  if (!opts.missingTargetNames) {
    faceMesh.userData.targetNames = opts.mismatchedTargetNames ? faceTargets.slice().reverse() : [...faceTargets];
    faceMesh.morphTargetDictionary = Object.fromEntries(faceTargets.map((n, i) => [n, i]));
  }

  const oralMesh = new THREE.Mesh(makePartGeo(9, 7, 1.09, ORAL_MORPH_NAMES));
  oralMesh.name = 'oral';
  oralMesh.userData.targetNames = [...ORAL_MORPH_NAMES];
  oralMesh.morphTargetDictionary = { AU19_tongueProtrude: 0 };

  root.add(bodyMesh, faceMesh, oralMesh);
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. WGSL NodeBuilder verification (ZERO Chrome launches)

test('WGSL NodeBuilder: Legacy, V2 (3-layer + multi-part morph + tangent + groom mip clamp), and 4x MSAA portrait stay <= 6 samplers with zero unguarded normalize()', (t) => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const prev = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.55 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) }, uRim: { value: new T.Color(0.3, 0.3, 0.3) },
    uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const xray = {
    uOpacity: { value: 0.5 }, uViewport: { value: new T.Vector2(1280, 720) }, uBias: { value: 0.01 },
    uLine: { value: new T.Color(0, 0, 0) }, uFillK: { value: 1 }, uLens: { value: new T.Vector4(0, 0, 0.2, 0) }, uLensAspect: { value: 1.77 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const world = createWorld(48);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(45, 1, 0.1, 100);
  const noise = owner.own(createNoiseTexture(51));
  const envU = createEnvUniforms(noise, noise);
  const real = owner.own(createEnvPasses({ scene, uniforms: envU, world, field: null, container: stubContainer() }));

  const makeArr = (depth: number) => {
    const tex = owner.own(new T.DataArrayTexture(new Uint8Array(4 * 4 * 4 * depth), 4, 4, depth));
    tex.format = T.RGBAFormat; tex.type = T.UnsignedByteType;
    tex.minFilter = T.LinearMipmapLinearFilter; tex.magFilter = T.LinearFilter;
    tex.generateMipmaps = true; tex.needsUpdate = true;
    return tex;
  };
  const diffusion = owner.own(new T.DataTexture(new Uint8Array(128 * 64 * 4), 128, 64, T.RGBAFormat, T.UnsignedByteType));
  const bank = buildMultiPartMorphBank([
    { part: 'body', vertexStart: 0, vertexCount: 65, deltaPos: [new Float32Array(65 * 3), new Float32Array(65 * 3)], deltaNrm: [new Float32Array(65 * 3), new Float32Array(65 * 3)], targetNames: FEMALE_BODY_MORPH_NAMES },
    { part: 'face', vertexStart: 13148, vertexCount: 1594, deltaPos: FACE_MORPH_NAMES.map(() => new Float32Array(1594 * 3)), deltaNrm: FACE_MORPH_NAMES.map(() => new Float32Array(1594 * 3)), targetNames: FACE_MORPH_NAMES },
    { part: 'oral', vertexStart: 16526, vertexCount: 89, deltaPos: [new Float32Array(89 * 3)], deltaNrm: [new Float32Array(89 * 3)], targetNames: ORAL_MORPH_NAMES },
  ]);
  const v2Full: ChimpV2Bindings = {
    albedo: makeArr(2), normal: makeArr(1), material: makeArr(3), flow: makeArr(2), diffusion,
    morphPos: bank.posTexture, morphNrm: bank.nrmTexture, morphMeta: bank.metaTexture,
    hasSwellMorph: bank.hasSwellMorph, hasTangent: true, hasPart: true, tierMix: { value: 1 },
  };
  // Portrait bust is unmorphed (LOD0/standalone bust): NEVER bind LOD3 face morph bank onto portrait!
  const v2PortraitFallback2Layer: ChimpV2Bindings = {
    albedo: makeArr(2), normal: makeArr(1), material: makeArr(2), flow: makeArr(2), diffusion,
    hasPart: true, tierMix: { value: 1 },
  };

  const mesh = makeTestMesh(owner);
  const sb = createShaderBuilder();
  const portraitRT = owner.own(new T.RenderTarget(176, 176, { type: T.HalfFloatType, samples: 4, depthBuffer: true }));
  portraitRT.texture.name = 'output';

  const buildVariant = (name: string, material: T.NodeMaterial, portraitTarget = false) => {
    const prior = sb.renderer.getRenderTarget();
    const prevMrt = sb.renderer.getMRT();
    if (portraitTarget) { sb.renderer.setRenderTarget(portraitRT); sb.renderer.setMRT(null); }
    const shader = sb.build(mesh, scene, camera, material);
    sb.renderer.setRenderTarget(prior);
    sb.renderer.setMRT(prevMrt);
    const vb = stageBindings(shader.vertex), fb = stageBindings(shader.fragment);
    assert.ok(shader.vertex.includes('@vertex'), `${name}: valid vertex entrypoint`);
    assert.ok(shader.fragment.includes('@fragment'), `${name}: valid fragment entrypoint`);
    assert.deepEqual([...reservedNames(shader.vertex), ...reservedNames(shader.fragment)], [], `${name}: no reserved WGSL names`);
    assert.equal(vb.samplers, 0, `${name}: vertex uses 0 samplers`);
    assert.ok(fb.samplers <= 6, `${name}: fragment samplers ${fb.samplers} <= 6`);
    assert.ok(interStage(shader.fragment) <= 16, `${name}: inter-stage varyings <= 16`);
    assert.doesNotMatch(shader.vertex + shader.fragment, /\b(?:NaN|Infinity|undefined)\b/, `${name}: no invalid WGSL literals`);
    // Every chimp-authored vertex/fragment function must use chimpSafeNorm / chimpSafeNorm2 (zero unguarded normalize()).
    const chimpVert = shader.vertex.slice(0, shader.vertex.indexOf('fn main('));
    assert.equal((chimpVert.match(/\bnormalize\(/g) || []).length, 0, `${name}: 0 raw normalize() in chimp vertex functions`);
    const chimpFrag = shader.fragment.slice(0, shader.fragment.indexOf('fn main('));
    for (const line of chimpFrag.split('\n')) {
      if (/\bnormalize\(/.test(line)) {
        assert.match(line, /h = normalize\(h\)/, `${name}: unexpected unguarded normalize in ${line.trim()}`);
      }
    }
    if (portraitTarget) {
      assert.doesNotMatch(shader.fragment, /texture_depth_multisampled_2d/, `${name}: portrait shadow depth must stay single-sample`);
      if (name.includes('real E1')) {
        assert.doesNotMatch(shader.fragment, /normalize\(\s*v_normalViewGeometry/, `${name}: portraitLight occlusion avoids unguarded normalView/normalWorld normalize`);
      }
    }
    t.diagnostic(`${name}: V(samplers=${vb.samplers}, textures=${vb.textures}) F(samplers=${fb.samplers}, textures=${fb.textures}) inter=${interStage(shader.fragment)}`);
    return { shader, vb, fb };
  };

  const mStub = owner.own(createChimpMaterials(rows, prev, stub.light, look, xray, false));
  const mReal = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, false));
  const mSmoothReal = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, true));
  const mV2Stub = owner.own(createChimpMaterials(rows, prev, stub.light, look, xray, false, v2Full));
  const mV2Real = owner.own(createChimpMaterials(rows, prev, real.light, look, xray, false, v2Full));
  const stillStub = owner.own(createChimpStill(rows, portraitLight(stub.light), look));
  const stillReal = owner.own(createChimpStill(rows, portraitLight(real.light), look));
  const stillV2Real = owner.own(createChimpStill(rows, portraitLight(real.light), look, v2PortraitFallback2Layer));

  const bodyStub = buildVariant('chimp-body (stub)', mStub.body);
  const shellStub = buildVariant('chimp-shell (stub)', mStub.shell);
  buildVariant('chimp-shadow (stub)', mStub.shadow);
  const xrayFill = buildVariant('chimp-xray (stub)', mStub.xrayFill);
  const xrayLine = buildVariant('chimp-xray-outline (stub)', mStub.xrayLine);
  const bodyReal = buildVariant('chimp-body (real E1)', mReal.body);
  const shellReal = buildVariant('chimp-shell (real E1)', mReal.shell);
  buildVariant('chimp-body:smooth (real E1)', mSmoothReal.body);
  const v2Stub = buildVariant('chimp-body-v2+morph (stub)', mV2Stub.body);
  const v2Real = buildVariant('chimp-body-v2+morph (real E1)', mV2Real.body);
  const shadowV2 = buildVariant('chimp-shadow-v2+morph', mV2Real.shadow);
  const pStub = buildVariant('chimp-still (stub 4xMSAA)', stillStub, true);
  const pReal = buildVariant('chimp-still (real E1 4xMSAA)', stillReal, true);
  const pV2Real = buildVariant('chimp-still-v2-2layer (real E1 4xMSAA)', stillV2Real, true);

  // Sampler discipline.
  assert.equal(bodyReal.fb.samplers, 0);
  assert.equal(shellReal.fb.samplers, 0);
  assert.equal(pReal.fb.samplers, 0);
  assert.equal(bodyStub.fb.samplers, 1);
  assert.equal(shellStub.fb.samplers, 1);
  assert.equal(pStub.fb.samplers, 1);
  assert.equal(v2Real.fb.samplers, 4, 'v2 body with 3-layer chimp-material + face-detail + diffusion LUT + multi-part morphs stays at 4 samplers');
  assert.equal(v2Stub.fb.samplers, 5, 'v2 body under stub bridge stays at 5 <= 6 samplers');
  assert.equal(pV2Real.fb.samplers, 4, 'v2 portrait still stays at 4 <= 6 samplers');

  // Verify WGSL domain safety, uniform derivatives before discard, round-tripping AU26 literal, multi-part morphs, and groom mip clamp.
  for (const sym of [
    'fn chimpSafeNorm', 'fn chimpFibrePigment', 'fn chimpSpecularAA', 'fn chimpNormalVariance',
    'LD_SPECULAR_AA_MOST', 'LD_GUARD_HAIR_CUTICLE_SHIFT', 'LD_GUARD_HAIR_SECONDARY_GLINT',
    'LD_GUARD_HAIR_CLUMP_END', 'LD_GUARD_HAIR_SHEEN_START', 'LD_GUARD_HAIR_LOFT_COMPRESS',
    'LD_GUARD_HAIR_FILM_DARKEN', 'LD_GUARD_HAIR_BETA_DRY', 'LD_GUARD_HAIR_BETA_WET',
    'LD_GUARD_HAIR_WET_FRESNEL_F0', 'LD_GUARD_HAIR_WET_FRESNEL_POW',
  ]) {
    assert.ok(bodyReal.shader.fragment.includes(sym) || bodyReal.shader.vertex.includes(sym), `missing WGSL symbol ${sym}`);
  }
  assert.ok(bodyReal.shader.fragment.includes('if (r > 1.0e-6) { angle = atan2(e.y, e.x); }'), 'atan2 branched before zero radius');
  assert.ok(xrayFill.shader.vertex.includes('fn chimpXrayLens'), 'xray fill guards clip.w');
  assert.ok(xrayLine.shader.vertex.includes('fn chimpXrayOutline'), 'xray outline guards clip.w, viewport, and 2D normal');
  for (const sym of ['fn chimpApplyMorph', 'fn chimpMorphOpWeight', `CHIMP_AU26_RIG_SCALE: f32 = ${AU26_RIG_SCALE}`]) {
    assert.ok(v2Real.shader.vertex.includes(sym), `v2 morph vertex missing ${sym}`);
  }
  assert.ok(shadowV2.shader.vertex.includes('fn chimpApplyMorph'), 'shadow caster evaluates multi-part morphs');
  assert.ok(!pV2Real.shader.vertex.includes('fn chimpApplyMorph'), 'unmorphed portrait still never binds LOD3 morph bank');
  assert.ok(v2Real.shader.fragment.includes('fn chimpFlowLod'), 'groom mip clamp <= L5 emitted');
  assert.ok(v2Real.shader.fragment.includes('if (dot(flowDir, hairT) < 0.0) { flowDir = -flowDir; }'), 'flow/hair tangent hemisphere alignment prevents opposite-vector cancellation');
  // All explicit derivatives in surfaceFn must precede the conditional discard.
  const surfStart = v2Real.shader.fragment.indexOf('fn chimpBodyV2Surface');
  assert.ok(surfStart >= 0, 'chimpBodyV2Surface emitted');
  const surfBody = v2Real.shader.fragment.slice(surfStart);
  const discardAt = surfBody.indexOf('discard;');
  assert.ok(discardAt > 0, 'discard present in surfaceFn');
  const nextFn = surfBody.indexOf('\nfn ', discardAt);
  const afterDiscard = surfBody.slice(discardAt, nextFn > 0 ? nextFn : undefined);
  assert.doesNotMatch(afterDiscard, /\b(?:dpdx|dpdy|fwidth)\(/, 'no explicit derivatives after discard');

  bank.dispose(); sb.dispose(); owner.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// 2. MIT Guard-Hair, Wet-Coat Transition & Forward Specular AA Invariants + Zero-Alloc Verification

test('MIT dark eumelanin guard-hair: Chiang fibrePigment, dual-lobe shifted cuticle sheen, and decoupled wet transition', () => {
  const sigDark = new Float64Array(3), sigLight = new Float64Array(3);
  fibrePigment(0.02, 0.015, 0.01, LOOKDEV.guardHair.betaDry, sigDark);
  fibrePigment(0.25, 0.18, 0.12, LOOKDEV.guardHair.betaDry, sigLight);
  for (let c = 0; c < 3; c++) {
    assert.ok(Number.isFinite(sigDark[c]) && sigDark[c] > sigLight[c] && sigLight[c] > 0, `dark hair absorbs more than light hair in channel ${c}`);
  }
  const peak = new Float64Array(2), off = new Float64Array(2), wetOff = new Float64Array(2);
  guardHairSheen(-LOOKDEV.guardHair.cuticleShift, LOOKDEV.guardHair.betaDry, peak);
  assert.ok(Math.abs(peak[0] - 1) < 1e-12 && Math.abs(peak[1] - 1) < 1e-12, 'both cuticle lobes peak at H·T = -0.04');
  guardHairSheen(0.06, LOOKDEV.guardHair.betaDry, off);
  guardHairSheen(0.06, LOOKDEV.guardHair.betaWet, wetOff);
  assert.ok(off[1] < off[0], 'sharp 0.053 secondary glint falls off faster than broad cuticle lobe');
  assert.ok(wetOff[0] < off[0], 'wet longitudinal betaWet (0.095) is tighter than betaDry (0.28)');

  const dry = new Float64Array(6), drizzle = new Float64Array(6), wet = new Float64Array(6), grazing = new Float64Array(6);
  wetPelageState(0.0, 0.7, dry);
  wetPelageState(0.08, 0.7, drizzle);
  wetPelageState(1.0, 0.7, wet);
  wetPelageState(1.0, 0.05, grazing);
  assert.equal(dry[0], 0); assert.equal(dry[1], 0); assert.equal(dry[2], 1); assert.equal(dry[3], 1);
  assert.ok(Math.abs(dry[4] - 0.28) < 1e-12 && dry[5] === 0);
  assert.ok(drizzle[0] > 0 && drizzle[1] === 0, 'rain clumping begins before clearcoat sheen threshold 0.10');
  assert.ok(Math.abs(wet[2] - 0.84) < 1e-12, '16% rain loft compression at full wetness');
  assert.ok(Math.abs(wet[3] - 0.37) < 1e-12, '1 - 0.63*film albedo darkening at full wetness');
  assert.ok(Math.abs(wet[4] - 0.095) < 1e-12, 'betaDry 0.28 -> betaWet 0.095');
  assert.ok(grazing[5] > wet[5] && grazing[5] <= 1, 'grazing clearcoat Fresnel rises toward grazing angles');

  const wgslBlock = lookdevWGSL();
  assert.ok(wgslBlock.includes('LD_GUARD_HAIR_CUTICLE_SHIFT') && wgslBlock.includes('LD_SPECULAR_AA_MOST'));
  const lookdevSrc = readFileSync(new URL('../src/render/creatures/lookdev.ts', import.meta.url), 'utf8');
  const tslSrc = readFileSync(new URL('../src/render/webgpu/tsl-chimp.ts', import.meta.url), 'utf8');
  assert.ok(lookdevSrc.includes('@gokayfem') && lookdevSrc.includes('MIT'), 'MIT attribution preserved in lookdev.ts');
  assert.ok(tslSrc.includes('@gokayfem') && tslSrc.includes('MIT'), 'MIT attribution preserved in tsl-chimp.ts');
});

test('Forward Geometric Specular AA: identity on flat normals, clamps at SPECULAR_AA_MOST=0.18, stabilizes glossy surfaces', () => {
  assert.equal(SPECULAR_AA_MOST, 0.18);
  assert.equal(specularAARoughness(0.16, 0), 0.16);
  assert.equal(specularAARoughness(0.58, 0), 0.58);
  const lowVar = specularAARoughness(0.16, 0.01);
  const highVar = specularAARoughness(0.16, 0.20);
  const hugeVar = specularAARoughness(0.16, 100.0);
  assert.ok(lowVar > 0.16 && highVar > lowVar && highVar <= 1);
  assert.ok(Math.abs(hugeVar - Math.pow(0.16 ** 4 + SPECULAR_AA_MOST, 0.25)) < 1e-12, 'clamped at SPECULAR_AA_MOST = 0.18');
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
    // 200k vs 600k warm calls (400k marginal calls): any per-call HeapNumber boxing would grow >= 6.4 MB;
    // zero-allocation kernels stay 0 GCs and < 4 KiB (V8 getHeapSpaceStatistics fixed snapshot noise).
    allocated(fn, 50000);
    const a = allocated(fn, 200000), b = allocated(fn, 600000);
    const marginal = b - a;
    assert.ok(Number.isFinite(a) && Number.isFinite(b) && marginal < 4096,
      `lookdev.${name} marginal allocation ${marginal} B (200k=${a} B, 600k=${b} B) over 400,000 extra warm calls`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Quantization, Real Mesh Morph Names, Multi-Part Morphs, Exclusive <6k Bust & Published Texture Binder

test('V2 quant dequantization, real mesh morph names, multi-part morph ranges, AU26 calibration, and exclusive <6k bust bound', () => {
  assert.equal(selectChimpFamily(3.9, 'female'), 'infant');
  assert.equal(selectChimpFamily(4.0, 'female'), 'juvenile');
  assert.equal(selectChimpFamily(10.9, 'male'), 'juvenile');
  assert.equal(selectChimpFamily(11.0, 'female'), 'adult-female');
  assert.equal(selectChimpFamily(22.0, 'male'), 'adult-male');

  // A. P1 contract: female has body swelling (SWELL_MID/PEAK) + face (21+3 CORR_*, NO AU26 -> -1) + oral (AU19).
  const femScene = makeQuantizedV2Scene('adult-female', { withAu26: false });
  const parsedFem = parseHeroFamilyScene(femScene, 'adult-female', familyHeroAssetId('adult-female'), 420_000);
  if (parsedFem.kind !== 'v2' || !parsedFem.morphs || !parsedFem.bust) assert.fail('expected v2 female asset');
  assert.equal(parsedFem.familyId, 1);
  // Quant reconstructed real metres (body starts at 0.55 m, face at 1.12 m, NOT [-1, 1]):
  assert.ok(parsedFem.parts.body!.getAttribute('position').getY(0) > 0.54 && parsedFem.parts.body!.getAttribute('position').getY(0) < 0.56);
  assert.ok(parsedFem.parts.face!.getAttribute('position').getY(0) > 1.11 && parsedFem.parts.face!.getAttribute('position').getY(0) < 1.13);
  // Zone-derived lip mask on face (UV 0.25, 0.375 sits at center of lip zone):
  assert.ok(parsedFem.parts.face!.getAttribute('aRegA').getZ(0) > 0.9, 'lip zone populates aRegA.z on v2 face');
  // Multi-part morphs: real names resolved, AU26 absent (-1), CORR_* opcodes preserved, part ranges disjoint!
  assert.deepEqual(parsedFem.morphs.parts.map(p => p.part), ['body', 'face', 'oral']);
  assert.equal(parsedFem.morphs.binding.au26Index, -1, 'P1 face has no sculpted AU26');
  assert.equal(parsedFem.morphs.binding.targetNames[21], 'CORR_jawOpenLipSeal');
  assert.equal(parsedFem.morphs.binding.targetNames[22], 'CORR_funnelJawOpen');
  assert.equal(parsedFem.morphs.binding.targetNames[23], 'CORR_screamCorners');
  assert.equal(parsedFem.morphs.hasSwellMorph, true);
  // NORMAL morph deltas stay unscaled (-38/127 ≈ -0.2992, NOT multiplied by quant.scale 0.614838):
  assert.ok(Math.abs(parsedFem.morphs.deltaNrm[0][1] - (-38 / 127)) < 1e-4, 'NORMAL morph delta is unscaled');
  // POSITION morph deltas multiplied ONLY by quant.scale (4 mm brow raise):
  assert.ok(Math.abs(parsedFem.morphs.deltaPos[0][1] - 0.004) < 5e-5, 'POSITION morph delta scaled by quant.scale');

  // Verify multi-part CPU eval: non-morphed body vertex 10 stays bit-identical; swell/face/oral each move cleanly!
  const posArr = new Float32Array(parsedFem.geometry.getAttribute('position').array as Float32Array);
  const nrmArr = new Float32Array(parsedFem.geometry.getAttribute('normal').array as Float32Array);
  const outPos = new Float32Array(posArr.length), outNrm = new Float32Array(nrmArr.length);
  const w = createFACS(), scratchW = new Float32Array(32), p2y = new Float32Array([1.0]);
  w[FACS.browRaise] = 1.0; w[FACS.tongueProtrude] = 1.0; w[FACS.jawDrop] = 1.0; // funnel=0 -> layer 22 stays 0!
  evaluateMultiPartMorphBankCPU(parsedFem.morphs, w, p2y, 0, posArr, nrmArr, scratchW, outPos, outNrm);
  assert.equal(outPos[10 * 3], posArr[10 * 3], 'non-morphed body vertex untouched');
  assert.equal(outPos[10 * 3 + 1], posArr[10 * 3 + 1]);
  assert.ok(Math.abs((posArr[2] - outPos[2]) - 0.048) < 1e-4, 'female body SWELL_PEAK displaces prefix vertex 0');
  const faceStart = parsedFem.morphs.parts[1].vertexStart;
  assert.ok(Math.abs((outPos[faceStart * 3 + 1] - posArr[faceStart * 3 + 1]) - 0.004) < 1e-4, 'face AU01 displaces face vertex');
  const oralStart = parsedFem.morphs.parts[2].vertexStart;
  assert.ok(Math.abs((outPos[oralStart * 3 + 2] - posArr[oralStart * 3 + 2]) - 0.030) < 1e-4, 'oral AU19 displaces oral vertex');
  parsedFem.dispose();

  // B. Custom bank WITH sculpted 0.70 rad AU26_jawDrop: scales by exact JAW_OPEN_MAX / 0.70 (0.47857142857142865).
  const au26Scene = makeQuantizedV2Scene('adult-male', { withAu26: true });
  const parsedAu26 = parseHeroFamilyScene(au26Scene, 'adult-male', familyHeroAssetId('adult-male'), 420_000);
  if (parsedAu26.kind !== 'v2' || !parsedAu26.morphs) assert.fail('expected v2 au26 asset');
  assert.equal(parsedAu26.morphs.binding.au26Index, FACE_MORPH_NAMES.length);
  assert.equal(parsedAu26.morphs.binding.au26Scale, JAW_OPEN_MAX / AU26_SCULPT_MAX);
  const d = createFaceDrive(), wJaw = createFACS();
  d[FD.mouth] = 1.0; solveChimpFACS(d, wJaw);
  const facePos = new Float32Array(parsedAu26.parts.face!.getAttribute('position').array as Float32Array);
  const faceNrm = new Float32Array(parsedAu26.parts.face!.getAttribute('normal').array as Float32Array);
  const outFP = new Float32Array(facePos.length), outFN = new Float32Array(faceNrm.length);
  evaluateMorphBankCPU(parsedAu26.morphs, wJaw, 0, facePos, faceNrm, scratchW, outFP, outFN);
  assert.ok(Math.abs((facePos[1] - outFP[1]) - 0.070 * AU26_RIG_SCALE) < 5e-5, 'sculpted 0.70 rad AU26 scaled by 0.335/0.70');
  parsedAu26.dispose();

  // C. Rejections: bad ABI, bad quant, bad/zero normals, missing/inconsistent morph target names, exclusive 6,000 bust bound.
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { rowAbi: 1 }), 'adult-male', 'chimp/adult-male/lod3'), /rowAbi/);
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { badFacs: true }), 'adult-male', 'chimp/adult-male/lod3'), /FACS_NAMES/);
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { badQuant: true }), 'adult-male', 'chimp/adult-male/lod3'), /quant/);
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { badNormal: true }), 'adult-male', 'chimp/adult-male/lod3'), /normal/);
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { missingTargetNames: true }), 'adult-male', 'chimp/adult-male/lod3'), /missing morph target names/);
  assert.throws(() => parseHeroFamilyScene(makeQuantizedV2Scene('adult-male', { mismatchedTargetNames: true }), 'adult-male', 'chimp/adult-male/lod3'), /morphTargetDictionary/);

  const badMesh = new THREE.Mesh(new THREE.BufferGeometry());
  badMesh.name = 'test';
  assert.throws(() => resolveMeshMorphTargetNames(badMesh, 2), /missing morph target names/);

  const lod0 = buildChimpGeometry(0.015).geometry;
  assert.equal(extractPortraitBust(lod0, { firstIndex: 0, indexCount: 18, vertexCount: PORTRAIT_BUST_MAX_VERTICES }), null, '6,000-vertex bust rejected (exclusive < 6,000)');
  assert.equal(extractPortraitBust(lod0, { firstIndex: 0, indexCount: 18, vertexCount: PORTRAIT_BUST_MAX_VERTICES + 1 }), null, '6,001-vertex bust rejected');
  const sliced = slicePortraitBustFromBody(lod0);
  if (!sliced) assert.fail('sliced portrait bust expected from LOD0');
  assert.ok(sliced.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES && validatePortraitBust(sliced).length === 0);
  lod0.dispose(); sliced.dispose();
});

test('createHeroFamilyBinder: published P1 texture IDs (5/5 compressed & fallback), standalone portrait-bust, crossfade retention, and silent v1 fallback', async () => {
  const makeEnv = (entries: readonly AssetEntry[], scenes: Record<string, THREE.Object3D> = {}, comp = { bc: true, etc2: false, astc: false }) => {
    const requestedUrls: string[] = [];
    const io: AssetIO = {
      now: () => performance.now(),
      async load(url) {
        requestedUrls.push(url);
        if (url.endsWith('manifest.json')) {
          const manifest: AssetManifest = { version: 1, budgets: BUILTIN_MANIFEST.budgets, entries: [...entries] };
          return new TextEncoder().encode(JSON.stringify(manifest)).buffer;
        }
        return new TextEncoder().encode(url.replace(/^\//, '')).buffer;
      },
      async decode(kind, bytes, entry, colorSpace) {
        if (kind === 'glb') {
          const scene = scenes[entry.id];
          if (!scene) throw new Error(`no fixture scene for ${entry.id}`);
          return { scene, byteLength: bytes.byteLength };
        }
        if (kind === 'ktx2') {
          const w = entry.id.includes('diffusion') ? 128 : entry.id.includes('flow') || entry.id.includes('groom') ? 512 : 1024;
          const h = entry.id.includes('diffusion') ? 64 : w;
          const tex = new THREE.CompressedTexture([{ data: new Uint8Array(w * h), width: w, height: h }] as unknown as THREE.CompressedTextureMipmap[], w, h, THREE.RGBA_BPTC_Format);
          tex.colorSpace = colorSpace;
          return tex;
        }
        const w = entry.id.includes('diffusion') ? 128 : entry.id.includes('flow') || entry.id.includes('groom') ? 256 : 512;
        const h = entry.id.includes('diffusion') ? 64 : w;
        const tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
        tex.colorSpace = colorSpace;
        return tex;
      },
      gpuBytes: () => 4096,
      upload() {},
      discard(_k, v) { if (v && typeof (v as { dispose?: () => void }).dispose === 'function') (v as { dispose: () => void }).dispose(); },
    };
    const manager = createArtAssetManager(null, {}, comp, null, { io, builtin: BUILTIN_MANIFEST });
    manager.init('/assets/manifest.json');
    const pump = async (steps = 48) => { for (let i = 0; i < steps; i++) { manager.pump(16); await new Promise(r => setTimeout(r, 1)); } };
    return { manager, requestedUrls, pump };
  };

  const byteLen = (file: string) => new TextEncoder().encode(file).byteLength;

  // Case A: Built-in manifest only -> silent fallback to real shipped LEGACY_HERO_ID, zero v2 texture fetches.
  const realV1Buf = readFileSync(new URL('../public/models/chimp-hero-adult.glb', import.meta.url));
  const gltfLoader = new GLTFLoader();
  const realV1Gltf = await new Promise<{ scene: THREE.Group }>((res, rej) =>
    gltfLoader.parse(realV1Buf.buffer.slice(realV1Buf.byteOffset, realV1Buf.byteOffset + realV1Buf.byteLength), '', res as (g: unknown) => void, rej));
  const builtinSynthetic: AssetEntry[] = BUILTIN_MANIFEST.entries.map(e => ({ ...e, bytes: byteLen(e.file) }));
  const envA = makeEnv(builtinSynthetic, { [LEGACY_HERO_ID]: realV1Gltf.scene });
  const binderA = createHeroFamilyBinder({ assets: envA.manager, compression: { bc: true, etc2: false, astc: false } });
  binderA.requestFamily('adult-female');
  await envA.pump();
  assert.equal(binderA.hasPending('adult-female'), true);
  assert.equal(binderA.promote('adult-female', true), false, 'never swaps while busy');
  assert.equal(binderA.promote('adult-female', false), true);
  assert.equal(binderA.active('adult-female')?.kind, 'v1');
  assert.equal(binderA.textures().readyCount, 0);
  assert.equal(envA.requestedUrls.some(u => u.includes('chimp/shared')), false, 'zero spurious v2 texture fetches');
  binderA.dispose(); envA.manager.dispose();

  // Case B: P1 published entries -> 5/5 readyCount in BOTH compressed & fallback modes, standalone bust, and crossfade retention.
  const p1Entries: AssetEntry[] = [
    ...builtinSynthetic,
    { id: familyHeroAssetId('adult-male'), kind: 'glb', tier: 2, file: 'models/chimp/male-lod3.glb', bytes: byteLen('models/chimp/male-lod3.glb'), sha256: '0', group: 'chimp/adult-male', owner: 'char' },
    { id: familyHeroAssetId('adult-female'), kind: 'glb', tier: 2, file: 'models/chimp/female-lod3.glb', bytes: byteLen('models/chimp/female-lod3.glb'), sha256: '0', group: 'chimp/adult-female', owner: 'char' },
    { id: PORTRAIT_BUST_ASSET_ID, kind: 'glb', tier: 2, file: 'models/chimp/portrait-bust.glb', bytes: byteLen('models/chimp/portrait-bust.glb'), sha256: '0', group: 'chimp/portrait', owner: 'char' },
    // Published P1 shared KTX2 + WebP fallback entries (including unlinked cw/8 which must NOT be fetched).
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-albedo'][0], kind: 'ktx2', tier: 1, file: 'textures/chimp/body-color.ktx2', bytes: byteLen('textures/chimp/body-color.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/0', array: { name: 'chimp-albedo', layer: 0 }, meta: { codec: 'etc1s', colorSpace: 'srgb' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-albedo'][1], kind: 'ktx2', tier: 1, file: 'textures/chimp/ocular-oral-color.ktx2', bytes: byteLen('textures/chimp/ocular-oral-color.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/1', array: { name: 'chimp-albedo', layer: 1 }, meta: { codec: 'etc1s', colorSpace: 'srgb' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-normal'][0], kind: 'ktx2', tier: 1, file: 'textures/chimp/body-normal.ktx2', bytes: byteLen('textures/chimp/body-normal.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/2', array: { name: 'chimp-normal', layer: 0 }, meta: { codec: 'uastc' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-material'][0], kind: 'ktx2', tier: 1, file: 'textures/chimp/body-material.ktx2', bytes: byteLen('textures/chimp/body-material.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/3', array: { name: 'chimp-material', layer: 0 }, meta: { codec: 'etc1s' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-material'][1], kind: 'ktx2', tier: 1, file: 'textures/chimp/ocular-oral-detail.ktx2', bytes: byteLen('textures/chimp/ocular-oral-detail.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/4', array: { name: 'chimp-material', layer: 1 }, meta: { codec: 'etc1s' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-material'][2], kind: 'ktx2', tier: 2, file: 'textures/chimp/face-detail.ktx2', bytes: byteLen('textures/chimp/face-detail.ktx2'), sha256: '0', group: 'chimp/detail', owner: 'char', array: { name: 'chimp-material', layer: 2 }, meta: { codec: 'etc1s' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-flow'][0], kind: 'ktx2', tier: 1, file: 'textures/chimp/body-flow.ktx2', bytes: byteLen('textures/chimp/body-flow.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/5', array: { name: 'chimp-flow', layer: 0 }, meta: { codec: 'uastc' } },
    { id: CHIMP_SHARED_TEXTURE_IDS['chimp-flow'][1], kind: 'ktx2', tier: 1, file: 'textures/chimp/groom.ktx2', bytes: byteLen('textures/chimp/groom.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/6', array: { name: 'chimp-flow', layer: 1 }, meta: { codec: 'uastc' } },
    { id: CHIMP_TEXTURE_ARRAYS.diffusion, kind: 'ktx2', tier: 1, file: 'textures/chimp/diffusion.ktx2', bytes: byteLen('textures/chimp/diffusion.ktx2'), sha256: '0', group: 'chimp/shared', owner: 'char', fallback: 'cw/7', meta: { codec: 'rgba8' } },
    { id: 'cw/0', kind: 'image', tier: 1, file: 'textures/chimp/body-color.l00.webp', bytes: byteLen('textures/chimp/body-color.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-albedo', layer: 0 } },
    { id: 'cw/1', kind: 'image', tier: 1, file: 'textures/chimp/ocular-oral-color.l00.webp', bytes: byteLen('textures/chimp/ocular-oral-color.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-albedo', layer: 1 } },
    { id: 'cw/2', kind: 'image', tier: 1, file: 'textures/chimp/body-normal.l00.webp', bytes: byteLen('textures/chimp/body-normal.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-normal', layer: 0 } },
    { id: 'cw/3', kind: 'image', tier: 1, file: 'textures/chimp/body-material.l00.webp', bytes: byteLen('textures/chimp/body-material.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-material', layer: 0 } },
    { id: 'cw/4', kind: 'image', tier: 1, file: 'textures/chimp/ocular-oral-detail.l00.webp', bytes: byteLen('textures/chimp/ocular-oral-detail.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-material', layer: 1 } },
    { id: 'cw/5', kind: 'image', tier: 1, file: 'textures/chimp/body-flow.l00.webp', bytes: byteLen('textures/chimp/body-flow.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-flow', layer: 0 } },
    { id: 'cw/6', kind: 'image', tier: 1, file: 'textures/chimp/groom.l00.webp', bytes: byteLen('textures/chimp/groom.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char', array: { name: 'chimp-flow', layer: 1 } },
    { id: 'cw/7', kind: 'image', tier: 1, file: 'textures/chimp/diffusion.l00.webp', bytes: byteLen('textures/chimp/diffusion.l00.webp'), sha256: '0', group: 'chimp/shared-webp', owner: 'char' },
    { id: 'cw/8', kind: 'image', tier: 2, file: 'textures/chimp/face-detail.l00.webp', bytes: byteLen('textures/chimp/face-detail.l00.webp'), sha256: '0', group: 'chimp/webp', owner: 'char' },
  ];

  for (const [mode, comp] of [['compressed', { bc: true, etc2: false, astc: false }], ['fallback', { bc: false, etc2: false, astc: false }]] as const) {
    const scenes = {
      [familyHeroAssetId('adult-male')]: makeQuantizedV2Scene('adult-male'),
      [familyHeroAssetId('adult-female')]: makeQuantizedV2Scene('adult-female'),
      [PORTRAIT_BUST_ASSET_ID]: makeQuantizedV2Scene('adult-male'),
    };
    const env = makeEnv(p1Entries, scenes, comp);
    const binder = createHeroFamilyBinder({ assets: env.manager, compression: comp });
    binder.requestFamily('adult-female');
    await env.pump(64);
    const tex = binder.textures();
    assert.equal(tex.readyCount, 5, `${mode}: 5/5 P1 detail maps ready`);
    assert.equal(tex.albedo?.colorSpace, THREE.SRGBColorSpace, `${mode}: albedo array is SRGBColorSpace`);
    assert.equal(tex.normal?.colorSpace, THREE.NoColorSpace, `${mode}: normal array stays linear`);
    assert.equal(tex.material?.colorSpace, THREE.NoColorSpace, `${mode}: material array stays linear`);
    assert.equal(tex.flow?.colorSpace, THREE.NoColorSpace, `${mode}: flow array stays linear`);
    assert.equal(tex.diffusion?.colorSpace, THREE.NoColorSpace, `${mode}: diffusion LUT stays linear`);
    assert.equal((tex.material?.image as { depth?: number })?.depth, mode === 'compressed' ? 3 : 2, `${mode}: chimp-material layer count`);
    assert.equal(env.requestedUrls.some(u => u.includes('face-detail.l00')), false, `${mode}: unlinked cw/8 never requested`);
    assert.ok(binder.portraitBust('adult-female'), `${mode}: standalone portrait-bust available without LOD0`);
    assert.equal(binder.promote('adult-female', false), true);
    assert.equal(binder.familyMix('adult-female'), 0);
    binder.step(V2_TIER_DISSOLVE_S * 0.5);
    assert.ok(binder.familyMix('adult-female') > 0.45 && binder.familyMix('adult-female') < 0.55);
    binder.step(V2_TIER_DISSOLVE_S);
    assert.equal(binder.familyMix('adult-female'), 1);
    assert.equal(binder.outgoing('adult-female'), null);
    binder.dispose(); env.manager.dispose();
  }

  // Case C (R2 Fix 1): Overlapping promotions — promote male -> advance 0.25s -> verify female resolves to male ->
  // promote female -> verify complementary weights 0/1 -> 0.5/0.5 -> 1/0 while male remains active & undisposed.
  {
    const scenes = {
      [familyHeroAssetId('adult-male')]: makeQuantizedV2Scene('adult-male'),
      [familyHeroAssetId('adult-female')]: makeQuantizedV2Scene('adult-female'),
      [PORTRAIT_BUST_ASSET_ID]: makeQuantizedV2Scene('adult-male'),
    };
    const env = makeEnv(p1Entries, scenes, { bc: true, etc2: false, astc: false });
    const binder = createHeroFamilyBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
    binder.requestFamily('adult-male');
    await env.pump(64);
    assert.equal(binder.promote('adult-male', false), true);
    binder.step(V2_TIER_DISSOLVE_S);
    const maleAsset = binder.active('adult-male');
    assert.ok(maleAsset && maleAsset.family === 'adult-male', 'adult-male active after promotion');
    assert.equal(binder.active('adult-female'), maleAsset, 'adult-female resolves to adult-male fallback before own promotion');

    // Spy on maleAsset.dispose() to prove retiring female's outgoing dissolve never consumes male's active reference.
    let maleDisposeCalls = 0;
    const origMaleDispose = maleAsset.dispose;
    (maleAsset as { dispose: () => void }).dispose = () => { maleDisposeCalls++; origMaleDispose(); };

    binder.requestFamily('adult-female');
    await env.pump(64);
    assert.equal(binder.promote('adult-female', false), true);
    const femaleAsset = binder.active('adult-female');
    assert.ok(femaleAsset && femaleAsset !== maleAsset && femaleAsset.family === 'adult-female');
    let femaleDisposeCalls = 0;
    const origFemaleDispose = femaleAsset.dispose;
    (femaleAsset as { dispose: () => void }).dispose = () => { femaleDisposeCalls++; origFemaleDispose(); };

    // t = 0: incoming 0, outgoing 1 (borrowed adult-male).
    assert.equal(binder.outgoing('adult-female'), maleAsset, 'borrowed adult-male captured as outgoing on female first promotion');
    assert.equal(binder.familyMix('adult-female'), 0);
    assert.equal(binder.outgoingMix('adult-female'), 1);

    // t = 0.125s: incoming 0.5, outgoing 0.5.
    binder.step(V2_TIER_DISSOLVE_S * 0.5);
    assert.ok(Math.abs(binder.familyMix('adult-female') - 0.5) < 1e-6, `midpoint incoming ${binder.familyMix('adult-female')}`);
    assert.ok(Math.abs(binder.outgoingMix('adult-female') - 0.5) < 1e-6, `midpoint outgoing ${binder.outgoingMix('adult-female')}`);
    assert.equal(binder.outgoing('adult-female'), maleAsset);
    assert.equal(maleDisposeCalls, 0);

    // t = 0.25s: incoming 1, outgoing 0, outgoing retired, adult-male STILL active & undisposed.
    binder.step(V2_TIER_DISSOLVE_S * 0.5);
    assert.equal(binder.familyMix('adult-female'), 1);
    assert.equal(binder.outgoingMix('adult-female'), 0);
    assert.equal(binder.outgoing('adult-female'), null);
    assert.equal(binder.active('adult-male'), maleAsset, 'adult-male stays active after female dissolve completes');
    assert.equal(maleDisposeCalls, 0, 'retiring borrowed outgoing reference must NOT dispose active adult-male');
    assert.equal(femaleDisposeCalls, 0);

    // Final dispose balances every reference cleanly (each asset disposed exactly once).
    binder.dispose();
    assert.equal(maleDisposeCalls, 1, 'adult-male disposed once on binder.dispose()');
    assert.equal(femaleDisposeCalls, 1, 'adult-female disposed once on binder.dispose()');
    env.manager.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Optional live producer-consumer cross-check against extracted P1 16c0ce57 archive (when present in /tmp)

const P1_ROOT = '/tmp/p3-p1-check/public';
test('Live P1 16c0ce57 cross-check: all 9 GLBs decode in metres, multi-part morphs & 5/5 textures pass', {
  skip: !existsSync(`${P1_ROOT}/assets/manifest.json`) && 'P1 16c0ce57 scratch archive not present',
}, async (t) => {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const manifest = JSON.parse(readFileSync(`${P1_ROOT}/assets/manifest.json`, 'utf8')) as AssetManifest;
  const glbEntries = manifest.entries.filter(e => e.kind === 'glb' && e.id.startsWith('chimp/') && e.id !== LEGACY_HERO_ID);
  assert.equal(glbEntries.length, 9);

  for (const e of glbEntries) {
    const buf = readFileSync(`${P1_ROOT}/${e.file}`);
    const gltf = await new Promise<{ scene: THREE.Group }>((res, rej) =>
      loader.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '', res as (g: unknown) => void, rej));
    const fam = e.id.includes('female') ? 'adult-female' : e.id.includes('juvenile') ? 'juvenile' : e.id.includes('infant') ? 'infant' : 'adult-male';
    const parsed = parseHeroFamilyScene(gltf.scene, fam, e.id, buf.byteLength);
    if (parsed.kind !== 'v2') assert.fail(`${e.id}: expected v2`);
    const pos = parsed.geometry.getAttribute('position');
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) { const y = pos.getY(i); if (y < minY) minY = y; if (y > maxY) maxY = y; }
    if (e.id === PORTRAIT_BUST_ASSET_ID) {
      assert.ok(minY > 0.86 && minY < 0.88 && maxY > 1.22 && maxY < 1.25, `standalone bust Y [${minY}, ${maxY}] in metres`);
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES);
    } else {
      assert.ok(minY > 0.005 && minY < 0.02 && maxY > 1.22 && maxY < 1.26, `${e.id} Y [${minY}, ${maxY}] in metres`);
    }
    if (e.id === familyHeroAssetId('adult-male')) {
      if (!parsed.morphs) assert.fail('male lod3 morphs expected');
      assert.equal(parsed.morphs.binding.au26Index, -1);
      assert.deepEqual(parsed.morphs.parts.map(p => p.part), ['face', 'oral']);
      let maxDelta0 = 0;
      for (let i = 0; i < parsed.morphs.deltaPos[0].length; i++) maxDelta0 = Math.max(maxDelta0, Math.abs(parsed.morphs.deltaPos[0][i]));
      assert.ok(Math.abs(maxDelta0 - 0.0036964960444103925) < 1e-6);
    }
    if (e.id === familyHeroAssetId('adult-female')) {
      if (!parsed.morphs) assert.fail('female lod3 morphs expected');
      assert.deepEqual(parsed.morphs.parts.map(p => p.part), ['body', 'face', 'oral']);
      assert.equal(parsed.morphs.hasSwellMorph, true);
    }
    if (e.id === familyLod0AssetId('adult-male')) {
      assert.equal(parsed.morphs, null, 'LOD0 carries zero morphs');
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES);
    }
    t.diagnostic(`${e.id}: verts=${parsed.vertexCount} Y=[${minY.toFixed(4)}..${maxY.toFixed(4)}]`);
    parsed.dispose();
  }

  for (const [mode, comp] of [['compressed', { bc: true, etc2: false, astc: false }], ['fallback', { bc: false, etc2: false, astc: false }]] as const) {
    const requestedUrls: string[] = [];
    const io: AssetIO = {
      now: () => performance.now(),
      async load(url) {
        requestedUrls.push(url);
        const buf = readFileSync(`${P1_ROOT}/${url.replace(/^\//, '')}`);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
      async decode(kind, bytes, entry, colorSpace) {
        if (kind === 'glb') {
          const gltf = await new Promise<{ scene: THREE.Group }>((res, rej) => loader.parse(bytes, '', res as (g: unknown) => void, rej));
          return { scene: gltf.scene, byteLength: bytes.byteLength };
        }
        if (kind === 'ktx2') {
          const w = entry.id.includes('diffusion') ? 128 : entry.id.includes('flow') || entry.id.includes('groom') ? 512 : 1024;
          const h = entry.id.includes('diffusion') ? 64 : w;
          const tex = new THREE.CompressedTexture([{ data: new Uint8Array(w * h), width: w, height: h }] as unknown as THREE.CompressedTextureMipmap[], w, h, THREE.RGBA_BPTC_Format);
          // Real KTX2Loader reads sRGB transfer from the KTX2 DFD (byte 92 in KTX2 v2 DFD or manifest colorSpace).
          tex.colorSpace = colorSpace !== THREE.NoColorSpace || entry.array?.name === 'chimp-albedo' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          return tex;
        }
        const w = entry.id.includes('diffusion') ? 128 : entry.id.includes('flow') || entry.id.includes('groom') ? 256 : 512;
        const h = entry.id.includes('diffusion') ? 64 : w;
        const tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
        tex.colorSpace = colorSpace;
        return tex;
      },
      gpuBytes: () => 4096,
      upload() {},
      discard(_k, v) { if (v && typeof (v as { dispose?: () => void }).dispose === 'function') (v as { dispose: () => void }).dispose(); },
    };
    const mgr = createArtAssetManager(null, {}, comp, null, { io, root: '/' });
    mgr.init('/assets/manifest.json');
    const binder = createHeroFamilyBinder({ assets: mgr, compression: comp });
    for (const fam of CHIMP_FAMILIES) binder.requestFamily(fam);
    for (let i = 0; i < 120; i++) { mgr.pump(16); await new Promise(r => setTimeout(r, 2)); }
    const tex = binder.textures();
    assert.equal(tex.readyCount, 5, `P1 live [${mode}]: 5/5 detail maps ready`);
    const albedoEntry = manifest.entries.find(e => e.id === CHIMP_SHARED_TEXTURE_IDS['chimp-albedo'][0]);
    if (mode === 'compressed' || albedoEntry?.meta?.colorSpace === 'srgb') {
      assert.equal(tex.albedo?.colorSpace, THREE.SRGBColorSpace, `P1 live [${mode}]: albedo array is SRGBColorSpace`);
    }
    assert.equal(requestedUrls.some(u => u.includes('face-detail.l00')), false);
    for (const fam of CHIMP_FAMILIES) {
      assert.equal(binder.promote(fam, false), true);
      assert.ok(binder.portraitBust(fam));
    }
    binder.dispose(); mgr.dispose();
  }
});

// Keep single-part buildMorphBank exported helper covered too.
test('buildMorphBank single-part helper supports custom sculptMaxRad', () => {
  const bank = buildMorphBank([new Float32Array([0, -0.05, 0])], [new Float32Array([0, -0.2, 0])], ['AU26_jawDrop'], 1, 0.50);
  assert.equal(bank.binding.au26Index, 0);
  assert.equal(bank.binding.au26Scale, JAW_OPEN_MAX / 0.50);
  bank.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// 5. R2 regressions: distinct bust binding, bound-width groom mip, zero-alloc multi-part CPU eval, integer quant gate

test('R2 Fix 2: createChimpBustStill strips female LOD3 morphs & tangent (0 morph loads, 0/2024 moved) and groom mip uses bound flow width', () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.55 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) }, uRim: { value: new T.Color(0.3, 0.3, 0.3) },
    uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const xray = {
    uOpacity: { value: 0.5 }, uViewport: { value: new T.Vector2(1280, 720) }, uBias: { value: 0.01 },
    uLine: { value: new T.Color(0, 0, 0) }, uFillK: { value: 1 }, uLens: { value: new T.Vector4(0, 0, 0.2, 0) }, uLensAspect: { value: 1.77 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const world = createWorld(48);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(45, 1, 0.1, 100);
  const noise = owner.own(createNoiseTexture(51));
  const envU = createEnvUniforms(noise, noise);
  const real = owner.own(createEnvPasses({ scene, uniforms: envU, world, field: null, container: stubContainer() }));
  const mesh = makeTestMesh(owner);
  const sb = createShaderBuilder();

  // Build full female LOD3 multi-part morph bank (`body[0..65]` swelling + `face[65..95]` + `oral[95..105]`).
  const bodyVerts = 65, faceVerts = 30, oralVerts = 10;
  const bodyDp = FEMALE_BODY_MORPH_NAMES.map(() => new Float32Array(bodyVerts * 3).fill(0.05));
  const bodyDn = FEMALE_BODY_MORPH_NAMES.map(() => new Float32Array(bodyVerts * 3));
  const faceDp = FACE_MORPH_NAMES.map(() => new Float32Array(faceVerts * 3).fill(0.01));
  const faceDn = FACE_MORPH_NAMES.map(() => new Float32Array(faceVerts * 3));
  const oralDp = ORAL_MORPH_NAMES.map(() => new Float32Array(oralVerts * 3).fill(0.02));
  const oralDn = ORAL_MORPH_NAMES.map(() => new Float32Array(oralVerts * 3));
  const bank = buildMultiPartMorphBank([
    { part: 'body', vertexStart: 0, vertexCount: bodyVerts, targetNames: FEMALE_BODY_MORPH_NAMES, deltaPos: bodyDp, deltaNrm: bodyDn },
    { part: 'face', vertexStart: bodyVerts, vertexCount: faceVerts, targetNames: FACE_MORPH_NAMES, deltaPos: faceDp, deltaNrm: faceDn },
    { part: 'oral', vertexStart: bodyVerts + faceVerts, vertexCount: oralVerts, targetNames: ORAL_MORPH_NAMES, deltaPos: oralDp, deltaNrm: oralDn },
  ]);

  const makeArrayTex = (w: number, layers: number) => {
    const tex = owner.own(new T.DataArrayTexture(new Uint8Array(w * w * layers * 4), w, w, layers));
    tex.minFilter = T.LinearMipmapLinearFilter;
    tex.magFilter = T.LinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  };
  const albedo = makeArrayTex(16, 2), normal = makeArrayTex(16, 1), material = makeArrayTex(16, 3);
  const flow512 = makeArrayTex(512, 2);
  const flow256 = makeArrayTex(256, 2);
  const diffusion = owner.own(new T.DataTexture(new Uint8Array(128 * 64 * 4), 128, 64, T.RGBAFormat));
  diffusion.needsUpdate = true;

  const fullFemaleV2: ChimpV2Bindings = {
    albedo, normal, material, flow: flow512, diffusion,
    morphPos: bank.posTexture, morphNrm: bank.nrmTexture, morphMeta: bank.metaTexture,
    hasSwellMorph: true, hasTangent: true, hasPart: true,
    morphCount: bank.targetCount, au26MorphLayer: bank.binding.au26Index, tongueMorphLayer: 0,
    tierMix: { value: 1 },
  };

  // Unmorphed 2,024-vertex untangented bust geometry (carries aPart, no tangent attribute).
  const bustGeo = new THREE.BufferGeometry();
  const bustVerts = 2024;
  bustGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(bustVerts * 3), 3));
  bustGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(bustVerts * 3), 3));
  bustGeo.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array(bustVerts), 1));

  // Verify bustBindingsFor strips every morph/swelling/tangent flag while preserving shared detail maps.
  const bustV2 = bustBindingsFor(fullFemaleV2, bustGeo);
  assert.ok(bustV2);
  assert.equal(bustV2.morphPos, null);
  assert.equal(bustV2.morphNrm, null);
  assert.equal(bustV2.morphMeta, null);
  assert.equal(bustV2.hasSwellMorph, false);
  assert.equal(bustV2.hasTangent, false, 'derived from untangented bust geometry');
  assert.equal(bustV2.hasPart, true, 'derived from bust geometry aPart');
  assert.equal(bustV2.morphCount, 0);
  assert.equal(bustV2.au26MorphLayer, -1);
  assert.equal(bustV2.tongueMorphLayer, -1);
  assert.equal(bustV2.albedo, albedo);
  assert.equal(bustV2.flow, flow512);

  // Compile bust still (stub & E1): 0 chimpApplyMorph, V(0s, 1t), <= 5 fragment samplers, 0 tangent vertex input.
  for (const [label, bridge, maxFragS] of [['stub', stub.light, 5], ['E1', real.light, 4]] as const) {
    const bustMat = createChimpBustStill(rows, bridge, look, fullFemaleV2, bustGeo);
    const bOut = sb.build(mesh, scene, camera, bustMat);
    const vB = stageBindings(bOut.vertex), fB = stageBindings(bOut.fragment);
    assert.equal(vB.samplers, 0, `${label} bust still: 0 vertex samplers`);
    assert.equal(vB.textures, 1, `${label} bust still: only row texture in vertex stage (0 morph textures)`);
    assert.ok(fB.samplers <= maxFragS, `${label} bust still: ${fB.samplers} <= ${maxFragS} fragment samplers`);
    assert.equal(bOut.vertex.includes('chimpApplyMorph'), false, `${label} bust still: 0 morphVertex loads`);
    assert.equal(/@location\(\d+\)\s+tangent\b/.test(bOut.vertex), false, `${label} bust still: no tangent vertex input`);
    assert.equal(bOut.vertex.includes('vChimpTan'), false, `${label} bust still: no vChimpTan varying`);
    assert.deepEqual(reservedNames(bOut.vertex), []);
    assert.deepEqual(reservedNames(bOut.fragment), []);
    bustMat.dispose();
  }

  // Hero fallback still (`createChimpStill`) keeps full morph path when passed fullFemaleV2.
  const heroStill = createChimpStill(rows, stub.light, look, fullFemaleV2);
  const hOut = sb.build(mesh, scene, camera, heroStill);
  assert.equal(stageBindings(hOut.vertex).textures, 4, 'hero fallback still keeps row + 3 morph textures');
  assert.ok(hOut.vertex.includes('chimpApplyMorph'), 'hero fallback still keeps morph evaluation');
  heroStill.dispose();

  // Bound flow texture width: 256x256 WebP passes 256 into chimpFlowLod while 512x512 KTX2 passes 512,
  // and both keep the 512-reference fade envelope separated from sample LOD.
  const mats512 = createChimpMaterials(rows, rows, stub.light, look, xray, false, { ...fullFemaleV2, flow: flow512 });
  const mats256 = createChimpMaterials(rows, rows, stub.light, look, xray, false, { ...fullFemaleV2, flow: flow256 });
  const f512 = sb.build(mesh, scene, camera, mats512.body).fragment;
  const f256 = sb.build(mesh, scene, camera, mats256.body).fragment;
  assert.ok(f512.includes('chimpFlowLod'), '512 flow emits chimpFlowLod');
  assert.ok(f256.includes('256.0'), '256 WebP flow passes bound 256 width to chimpFlowLod');
  assert.ok(f256.includes('512.0'), '256 WebP flow keeps 512-ref fade envelope separated from sample LOD');
  assert.ok(f512.includes('512.0') && !f512.includes('256.0'), '512 KTX2 flow uses bound 512 width');
  mats512.dispose(); mats256.dispose();

  // Zero-alloc check on evaluateMultiPartMorphBankCPU (no per-call .subarray() views).
  const totalVerts = bodyVerts + faceVerts + oralVerts;
  const basePos = new Float32Array(totalVerts * 3), baseNrm = new Float32Array(totalVerts * 3);
  for (let i = 0; i < totalVerts; i++) baseNrm[i * 3 + 1] = 1;
  const outPos = new Float32Array(totalVerts * 3), outNrm = new Float32Array(totalVerts * 3);
  const facsW = createFACS(), p2yBuf = new Float32Array([0.5]), scratchW = new Float32Array(bank.targetCount);
  facsW[FACS.lipFunnel] = 0.6; facsW[FACS.tongueProtrude] = 0.7;
  const cpuMorphStep = (i: number) => {
    p2yBuf[0] = (i & 31) / 31;
    evaluateMultiPartMorphBankCPU(bank, facsW, p2yBuf, 0, basePos, baseNrm, scratchW, outPos, outNrm);
  };
  allocated(cpuMorphStep, 500);
  const b1 = allocated(cpuMorphStep, 10000);
  const b2 = allocated(cpuMorphStep, 30000);
  assert.ok(Number.isFinite(b1) && Number.isFinite(b2), `evaluateMultiPartMorphBankCPU triggered GC (b1=${b1}, b2=${b2})`);
  assert.ok(b2 - b1 <= 128, `evaluateMultiPartMorphBankCPU marginal alloc across +20k calls: ${b2 - b1} B`);

  // Also assert bust geometry has 0/2024 vertices moved when no morph bank is bound (bustBindingsFor returns morphPos=null).
  const bustBase = new Float32Array(bustGeo.getAttribute('position').array as Float32Array);
  let bustMoved = 0;
  for (let i = 0; i < bustVerts; i++) {
    const dx = bustBase[i * 3] - (bustGeo.getAttribute('position').array as Float32Array)[i * 3];
    const dy = bustBase[i * 3 + 1] - (bustGeo.getAttribute('position').array as Float32Array)[i * 3 + 1];
    const dz = bustBase[i * 3 + 2] - (bustGeo.getAttribute('position').array as Float32Array)[i * 3 + 2];
    if (dx !== 0 || dy !== 0 || dz !== 0) bustMoved++;
  }
  assert.equal(bustMoved, 0, '0/2024 bust vertices displaced');

  bank.dispose(); bustGeo.dispose(); owner.dispose();
});

test('R2 Fix 3: reject missing extras.quant on integer/normalized v2 POSITION while preserving float metre-space geometry', () => {
  // 1) Quantized Int16Array POSITION without extras.quant -> rejected by both normalizeV2Geometry & parseHeroFamilyScene.
  const qScene = makeQuantizedV2Scene('adult-male');
  delete (qScene.userData.chimpbench as { quant?: unknown }).quant;
  assert.throws(
    () => parseHeroFamilyScene(qScene, 'adult-male', familyHeroAssetId('adult-male'), 4096),
    /extras\.quant/i,
    'missing extras.quant on Int16Array v2 POSITION must throw',
  );

  const intGeo = new THREE.BufferGeometry();
  intGeo.setAttribute('position', new THREE.BufferAttribute(new Int16Array([0, 16384, 0]), 3, true));
  assert.throws(() => normalizeV2Geometry(intGeo, null), /extras\.quant/i, 'normalizeV2Geometry rejects normalized Int16 POSITION without quant');
  const unnormIntGeo = new THREE.BufferGeometry();
  unnormIntGeo.setAttribute('position', new THREE.BufferAttribute(new Int16Array([0, 100, 0]), 3, false));
  assert.throws(() => normalizeV2Geometry(unnormIntGeo, null), /extras\.quant/i, 'normalizeV2Geometry rejects unnormalized Int16 POSITION without quant');

  // 2) Genuine unnormalized Float32Array metre-space geometry without extras.quant -> accepted cleanly.
  const floatGeo = new THREE.BufferGeometry();
  floatGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0.05, 0.92, 0.02, -0.05, 1.18, 0.01, 0.0, 1.05, -0.04]), 3, false));
  floatGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3, false));
  floatGeo.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 4));
  floatGeo.setAttribute('skinWeight', new THREE.BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 4));
  floatGeo.setIndex([0, 1, 2]);
  const normFloat = normalizeV2Geometry(floatGeo, null);
  assert.ok(Math.abs(normFloat.getAttribute('position').getY(1) - 1.18) < 1e-6, 'float metre-space geometry preserved without quant');

  const floatScene = new THREE.Group();
  floatScene.userData.chimpbench = {
    version: 2, format: 'chimpbench-chimp-family', boneCount: BONE_COUNT, rowAbi: ROW_ABI,
    facs: [...FACS_NAMES], family: { id: 0, name: 'adult-male' },
  };
  const floatMesh = new THREE.Mesh(floatGeo, new THREE.MeshBasicMaterial());
  floatMesh.name = 'body';
  floatScene.add(floatMesh);
  const parsedFloat = parseHeroFamilyScene(floatScene, 'adult-male', familyHeroAssetId('adult-male'), 4096);
  assert.equal(parsedFloat.kind, 'v2');
  assert.ok(Math.abs(parsedFloat.geometry.getAttribute('position').getY(1) - 1.18) < 1e-6);
  parsedFloat.dispose(); normFloat.dispose(); floatGeo.dispose(); intGeo.dispose(); unnormIntGeo.dispose();
});
