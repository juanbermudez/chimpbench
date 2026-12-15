// Wave 3 C3-E Node integration & stress suite (ZERO Chrome):
//   1. Real P1 R1 (90640f1d) 9/9 GLBs + 5/5 sRGB detail textures across BC7 KTX2, ASTC-only, and WebP fallback
//   2. createC3PortraitHost + createC3GpuPortrait wired to GpuLedger + real WGSLNodeBuilder (E1 0v/4f & stub 0v/5f)
//   3. Adversarial ledger controls (reserveBust refusal, bindBust rollback, >=6k/invalid fallback, swap/dispose 0 B)
//   4. AU26 0.335 rad parity, safe normalization on degenerate normals/tangents, MIT lookdev & GP-1 zero-alloc stress
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import * as THREE from 'three';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  LEGACY_HERO_ID, createArtAssetManager,
  type AssetIO, type AssetManifest, type Compression,
} from '../src/render/assets';
import { buildChimpGeometry } from '../src/render/creatures/body';
import {
  CHIMP_FAMILIES, PORTRAIT_BUST_ASSET_ID, PORTRAIT_BUST_MAX_VERTICES, V2_TIER_DISSOLVE_S,
  familyHeroAssetId, familyLod0AssetId, isPortraitBustValid, parseHeroFamilyScene, selectChimpFamily,
  validatePortraitBust, type ChimpFamily,
} from '../src/render/creatures/body-hero';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, C3_LOOKDEV_IN, C3_LOOKDEV_IN_SIZE, C3_LOOKDEV_OUT, C3_LOOKDEV_OUT_SIZE,
  JAW_OPEN_MAX, SPECULAR_AA_MOST, createC3HeroBinder, evaluateC3LookdevAt,
  safeNormalize3At, safeNormalizeTangent4At,
} from '../src/render/creatures/c3-hero-binder';
import { FACS, createFACS, createFaceDrive } from '../src/render/creatures/face';
import { LOOKDEV, fibrePigment, guardHairSheen, specularAARoughness, wetPelageState } from '../src/render/creatures/lookdev';
import { PORTRAIT_LAYER, PORTRAIT_SIZE, type PortraitSubject } from '../src/render/creatures/portrait';
import { PI, POSE_SIZE, ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { Owner, createNoiseTexture } from '../src/render/env/shared';
import {
  PORTRAIT_BUST_LEDGER_ROW, PORTRAIT_LEDGER_ROW, createC3GpuPortrait, createC3PortraitHost,
} from '../src/render/webgpu/c3-bust-host';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses, createEnvUniforms } from '../src/render/webgpu/env-passes';
import { LEDGER_CAP, createGpuLedger, type GpuLedger } from '../src/render/webgpu/ledger';
import { tapDevice } from '../src/render/webgpu/gpu-tap';
import { createChimpMaterials, createChimpStill } from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import {
  PORTRAIT_BYTES, PORTRAIT_READBACK_BYTES, PORTRAIT_ROW, createGpuPortrait, portraitBustBytes,
  type PortraitRenderer,
} from '../src/render/webgpu/webgpu-portrait';
import { createWorld } from '../src/simulation';
import { installDom, stubContainer } from './helpers/dom-stub';
import { createShaderBuilder, reservedNames, stageBindings } from './helpers/wgsl-build';

installDom();

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const newSpace = () => {
  for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size;
  return -1;
};
function allocated(fn: (i: number) => void, n: number, warmup = Math.max(2000, n)): number {
  for (let i = 0; i < warmup; i++) fn(i);
  gc();
  const prof = new v8.GCProfiler();
  prof.start();
  const a = newSpace();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpace();
  const gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}
function marginalAllocated(fn: (i: number) => void, n1: number, n2: number, warmup = Math.max(2000, n1), rounds = 3): number {
  let best = Infinity;
  for (let r = 0; r < rounds; r++) {
    const b1 = allocated(fn, n1, r === 0 ? warmup : 200);
    const b2 = allocated(fn, n2, 200);
    if (Number.isFinite(b1) && Number.isFinite(b2)) {
      const d = b2 - b1;
      if (d < best) best = d;
    }
  }
  return best;
}

const PUBLIC_ROOT = new URL('../public/', import.meta.url);
const readPublic = (rel: string): Buffer => readFileSync(new URL(rel.replace(/^\//, ''), PUBLIC_ROOT));

async function createRealP1AssetEnv(compression: Compression) {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const requestedUrls: string[] = [];
  const io: AssetIO = {
    now: () => performance.now(),
    async load(url) {
      requestedUrls.push(url);
      const buf = readPublic(url);
      return Uint8Array.from(buf).buffer;
    },
    async decode(kind, bytes, entry, colorSpace) {
      if (kind === 'glb') {
        const gltf = await loader.parseAsync(bytes, '');
        return { scene: gltf.scene, byteLength: bytes.byteLength };
      }
      if (kind === 'ktx2' && entry.meta?.codec !== 'rgba8') {
        const w = entry.id.includes('diffusion') ? 128 : entry.id.includes('flow') || entry.id.includes('groom') ? 512 : 1024;
        const h = entry.id.includes('diffusion') ? 64 : w;
        const tex = new THREE.CompressedTexture(
          [{ data: new Uint8Array(w * h), width: w, height: h }] as unknown as THREE.CompressedTextureMipmap[],
          w,
          h,
          THREE.RGBA_BPTC_Format,
        );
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
    discard(_kind, value) {
      if (value && typeof (value as { dispose?: () => void }).dispose === 'function') {
        (value as { dispose: () => void }).dispose();
      }
    },
  };
  const manager = createArtAssetManager(null, {}, compression, null, { io, root: '/' });
  manager.init('/assets/manifest.json');
  const pump = async (steps = 120) => {
    for (let i = 0; i < steps; i++) {
      manager.pump(16);
      await new Promise(r => setTimeout(r, 1));
    }
  };
  return { manager, requestedUrls, pump };
}

function makeStubPortraitCanvas() {
  let puts = 0;
  const canvas = {
    width: 0,
    height: 0,
    hidden: true,
    dataset: {} as Record<string, string>,
    getContext: () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData() { puts++; },
    }),
  } as unknown as HTMLCanvasElement;
  return { canvas, getPuts: () => puts };
}

function makePortraitPixels(): Uint16Array {
  const pixels = new Uint16Array(PORTRAIT_READBACK_BYTES / 2);
  for (let y = 0; y < PORTRAIT_SIZE; y++) {
    for (let x = 0; x < PORTRAIT_SIZE; x++) {
      const v = [0.24, 0.19, 0.14, 1.0].map(c => T.DataUtils.toHalfFloat(c));
      pixels.set(v, (y * PORTRAIT_ROW + x) * 4);
    }
  }
  return pixels;
}

function makePortraitSource() {
  return {
    portrait: (_id: number, out: PortraitSubject) => {
      out.head.set(0, 1.12, 0);
      out.face.set(0, 0, 1);
      out.up.set(0, 1, 0);
      out.size = 1.4;
      return true;
    },
  };
}

function makeSyntheticBust(vCount: number, badNormal = false): T.BufferGeometry {
  const g = new T.BufferGeometry();
  const attrs = [
    ['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4],
    ['aRegA', 4], ['aRegB', 4], ['aRegC', 4],
  ] as const;
  for (const [name, size] of attrs) {
    const arr = new Float32Array(vCount * size);
    if (name === 'normal' && !badNormal) for (let i = 0; i < vCount; i++) arr[i * 3 + 1] = 1;
    if (name === 'aSkinWeight') for (let i = 0; i < vCount; i++) arr[i * 4] = 1;
    g.setAttribute(name, new T.Float32BufferAttribute(arr, size));
  }
  g.setAttribute('uv', new T.Float32BufferAttribute(new Float32Array(vCount * 2), 2));
  g.setAttribute('aPart', new T.Float32BufferAttribute(new Float32Array(vCount), 1));
  g.setIndex([0, 1, 2]);
  return g;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Real P1 R1 (90640f1d) 9/9 GLBs & 5/5 sRGB Textures across BC7 KTX2, ASTC-only, and WebP fallback

test('P1 R1 real 9/9 GLBs parse in metres with 0 bust morph contamination and 5/5 sRGB/linear textures bind across BC7, ASTC-only & WebP', async () => {
  // Verify 4-family selector across age/sex boundaries.
  assert.equal(selectChimpFamily(0.0, 'male'), 'infant');
  assert.equal(selectChimpFamily(3.99, 'female'), 'infant');
  assert.equal(selectChimpFamily(4.0, 'male'), 'juvenile');
  assert.equal(selectChimpFamily(10.99, 'female'), 'juvenile');
  assert.equal(selectChimpFamily(11.0, 'female'), 'adult-female');
  assert.equal(selectChimpFamily(11.0, 'male'), 'adult-male');
  assert.equal(selectChimpFamily(28.0, 'female'), 'adult-female');
  assert.equal(selectChimpFamily(35.0, 'male'), 'adult-male');

  // Parse all 9/9 shipped P1 GLBs directly and verify dequantization, family IDs, morph banks, and bust isolation.
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const manifest = JSON.parse(readPublic('assets/manifest.json').toString('utf8')) as AssetManifest;
  const glbEntries = manifest.entries.filter(e => e.kind === 'glb' && e.id.startsWith('chimp/') && e.id !== LEGACY_HERO_ID);
  assert.equal(glbEntries.length, 9, '9/9 chimp GLBs present in public/assets/manifest.json');

  for (const e of glbEntries) {
    const buf = readPublic(e.file);
    assert.equal(buf.byteLength, e.bytes, `${e.id}: exact manifest byte size`);
    const gltf = await loader.parseAsync(Uint8Array.from(buf).buffer, '');
    // Pass a deliberate mismatched fallback hint to prove parseHeroFamilyScene resolves family from extras.family.id.
    const parsed = parseHeroFamilyScene(gltf.scene, 'infant', e.id, buf.byteLength);
    if (parsed.kind !== 'v2') assert.fail(`${e.id}: expected v2`);

    const expectedFam: ChimpFamily = e.id.includes('female')
      ? 'adult-female'
      : e.id.includes('juvenile')
        ? 'juvenile'
        : e.id.includes('infant')
          ? 'infant'
          : 'adult-male';
    assert.equal(parsed.family, expectedFam, `${e.id}: family resolved from GLB extras.family.id`);

    const pos = parsed.geometry.getAttribute('position');
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (e.id === PORTRAIT_BUST_ASSET_ID) {
      assert.ok(minY > 0.80 && minY < 0.90 && maxY > 1.20 && maxY < 1.26, `portrait-bust Y [${minY}, ${maxY}] m`);
      assert.ok(parsed.morphs && parsed.morphs.targetCount === 4, 'standalone portrait-bust carries 4 stored lid targets');
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count === 5262 && parsed.bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES);
      assert.deepEqual(validatePortraitBust(parsed.bust), []);
      assert.ok(parsed.bust.getAttribute('tangent'), 'standalone bust carries MikkTSpace tangent');
      assert.ok(parsed.bust.getAttribute('uv') && parsed.bust.getAttribute('aPart'), 'bust carries uv & aPart');
    } else if (e.id.endsWith('/lod0')) {
      assert.ok(minY > 0.005 && minY < 0.025 && maxY > 1.22 && maxY < 1.26, `${e.id} Y [${minY}, ${maxY}] m`);
      assert.equal(parsed.morphs, null, `${e.id} LOD0 carries 0 morphs (0 female/male bust morph contamination)`);
      const expectedBustVerts: Record<ChimpFamily, number> = {
        'adult-male': 3657, 'adult-female': 3657, juvenile: 2557, infant: 1992,
      };
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count === expectedBustVerts[expectedFam], `${e.id} <6k bust prefix`);
      assert.ok(parsed.bust.getAttribute('tangent'), `${e.id} bust carries MikkTSpace tangent`);
      assert.deepEqual(validatePortraitBust(parsed.bust), []);
    } else {
      assert.ok(minY > 0.005 && minY < 0.025 && maxY > 1.22 && maxY < 1.26, `${e.id} Y [${minY}, ${maxY}] m`);
      assert.ok(parsed.morphs, `${e.id} LOD3 carries multi-part morph bank`);
      if (expectedFam === 'adult-female') {
        assert.deepEqual(parsed.morphs.parts.map(p => p.part), ['body', 'face', 'oral']);
        assert.equal(parsed.morphs.hasSwellMorph, true);
      } else {
        assert.deepEqual(parsed.morphs.parts.map(p => p.part), ['face', 'oral']);
        assert.equal(parsed.morphs.hasSwellMorph, false);
      }
      assert.ok(parsed.geometry.getAttribute('tangent'), `${e.id} LOD3 carries MikkTSpace tangent`);
      assert.ok(parsed.geometry.getAttribute('aPart'), `${e.id} LOD3 carries aPart`);
    }
    parsed.dispose();
  }

  // Exercise createC3HeroBinder end-to-end across BC7 KTX2, ASTC-only, and WebP fallback.
  const routes: readonly [string, Compression, number][] = [
    ['BC7 KTX2', { bc: true, etc2: false, astc: false }, 3],
    ['ASTC-only', { bc: false, etc2: false, astc: true }, 2],
    ['WebP fallback', { bc: false, etc2: false, astc: false }, 2],
  ];
  for (const [label, comp, expectedMaterialLayers] of routes) {
    const env = await createRealP1AssetEnv(comp);
    const binder = createC3HeroBinder({ assets: env.manager, compression: comp });
    binder.requestAllFamilies();
    await env.pump(140);

    // 5/5 shared textures resident with exact sRGB on albedo and linear on all other maps.
    const tex = binder.textures();
    assert.equal(tex.readyCount, 5, `${label}: 5/5 shared detail textures ready`);
    const csReport = binder.verifyTextureColorSpaces();
    assert.equal(csReport.ok, true, `${label}: texture colorSpace problems: ${csReport.problems.join('; ')}`);
    assert.equal(tex.albedo?.colorSpace, THREE.SRGBColorSpace, `${label}: chimp-albedo is SRGBColorSpace`);
    assert.equal(tex.normal?.colorSpace, THREE.NoColorSpace, `${label}: chimp-normal is linear`);
    assert.equal(tex.material?.colorSpace, THREE.NoColorSpace, `${label}: chimp-material is linear`);
    assert.equal(tex.flow?.colorSpace, THREE.NoColorSpace, `${label}: chimp-flow is linear`);
    assert.equal(tex.diffusion?.colorSpace, THREE.NoColorSpace, `${label}: diffusion is linear`);
    assert.equal((tex.material?.image as { depth?: number })?.depth, expectedMaterialLayers, `${label}: chimp-material depth`);
    assert.equal(env.requestedUrls.some(u => u.includes('face-detail') && u.endsWith('.webp')), false, `${label}: unlinked cw/8 never fetched`);

    // Busy guard + 4-family promotion + dissolve completion.
    assert.equal(binder.promoteAll(true), 0, `${label}: never promotes while busy`);
    assert.equal(binder.promoteAll(false), 4, `${label}: all 4 families promote when quiet`);
    assert.equal(binder.tierMix.value, 0);
    binder.step(V2_TIER_DISSOLVE_S * 0.5);
    assert.ok(binder.tierMix.value > 0.45 && binder.tierMix.value < 0.55);
    binder.step(V2_TIER_DISSOLVE_S);
    assert.equal(binder.tierMix.value, 1);

    // All 4 families + standalone portrait bust resolve cleanly (<6,000 verts).
    const standalone = binder.standalonePortraitBust();
    assert.ok(standalone && standalone.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES, `${label}: standalone bust ready`);
    for (const [age, sex, expectedFam] of [
      [2, 'male', 'infant'], [7, 'female', 'juvenile'], [16, 'female', 'adult-female'], [20, 'male', 'adult-male'],
    ] as const) {
      assert.equal(binder.resolveFamily(age, sex), expectedFam);
      const act = binder.active(expectedFam);
      assert.ok(act && act.kind === 'v2' && act.family === expectedFam, `${label}: ${expectedFam} active`);
      const bust = binder.portraitBustFor(age, sex);
      assert.ok(bust && bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES, `${label}: ${expectedFam} <6k bust`);
      const v2 = binder.v2Bindings(expectedFam);
      assert.ok(v2 && v2.albedo && v2.morphPos && v2.morphNrm && v2.morphMeta, `${label}: ${expectedFam} v2Bindings`);
      const bV2 = binder.bustBindings(expectedFam, bust as unknown as T.BufferGeometry);
      assert.ok(bV2 && bV2.albedo && bV2.morphPos === null && bV2.morphNrm === null && bV2.morphMeta === null && !bV2.hasSwellMorph);
    }

    binder.dispose();
    env.manager.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 2. End-to-end C3 Portrait Host + Real Bust WGSL Compilation (E1 0v/4f & Stub 0v/5f, 0 bust morphs, MIT + SpecAA)

test('createC3GpuPortrait + WGSLNodeBuilder: real P1 busts emit 0v/4f (E1) & 0v/5f (stub), 0 morph loads, MIT guard-hair + SpecAA', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.65 },
    uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) },
    uExposure: { value: 1 },
    uSkyBounce: { value: 0.3 },
  };
  const xray = {
    uOpacity: { value: 0.5 },
    uViewport: { value: new T.Vector2(1280, 720) },
    uBias: { value: 0.01 },
    uLine: { value: new T.Color(0, 0, 0) },
    uFillK: { value: 1 },
    uLens: { value: new T.Vector4(0, 0, 0.2, 0) },
    uLensAspect: { value: 1.77 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const world = createWorld(48);
  const envScene = new T.Scene();
  const noise = owner.own(createNoiseTexture(51));
  const envU = createEnvUniforms(noise, noise);
  const real = owner.own(createEnvPasses({ scene: envScene, uniforms: envU, world, field: null, container: stubContainer() }));
  const sb = createShaderBuilder();
  const pixels = makePortraitPixels();
  const source = makePortraitSource();

  for (const [mode, comp] of [
    ['BC7', { bc: true, etc2: false, astc: false }],
    ['WebP', { bc: false, etc2: false, astc: false }],
  ] as const) {
    const env = await createRealP1AssetEnv(comp);
    const binder = createC3HeroBinder({ assets: env.manager, compression: comp });
    binder.requestAllFamilies();
    await env.pump(140);
    assert.equal(binder.promoteAll(false), 4);
    binder.step(V2_TIER_DISSOLVE_S);

    const femaleAsset = binder.active('adult-female')!;
    const femaleV2 = binder.v2Bindings('adult-female')!;
    assert.equal(femaleV2.hasSwellMorph, true, `${mode}: female hero carries swelling morph bank`);

    for (const [bridgeName, bridge, expectedFragSamplers] of [
      ['E2', real.light, 5],
      ['stub', stub.light, 5],
    ] as const) {
      const ledger = createGpuLedger(LEDGER_CAP.high);
      const scene = new T.Scene();
      const heroGeo = femaleAsset.geometry.clone() as unknown as T.BufferGeometry;
      heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
      heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
      const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
      heroMesh.name = 'chimp-portrait';
      heroMesh.layers.set(PORTRAIT_LAYER);
      scene.add(heroMesh);

      const compiledMeshes: { mesh: T.Mesh; vertex: string; fragment: string }[] = [];
      let rt: T.RenderTarget | null = null;
      const renderer = {
        getRenderTarget: () => rt,
        setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
        getClearColor: (c: T.Color) => c.setHex(0),
        getClearAlpha: () => 1,
        setClearColor() {},
        compileAsync: async (mesh: T.Object3D, cam: T.Camera, sc: T.Scene) => {
          const m = mesh as T.Mesh;
          const out = sb.build(m, sc, cam, m.material as T.NodeMaterial);
          compiledMeshes.push({ mesh: m, vertex: out.vertex, fragment: out.fragment });
        },
        render() {},
        readRenderTargetPixelsAsync: async () => pixels,
      } as unknown as PortraitRenderer;

      // Feed the full female v2 bindings (WITH 3-part morph bank + swelling) into C3PortraitHost:
      // bindBust MUST strip morphs so bust WGSL emits 0 morph loads while deriving tangent from the bust geometry!
      const familyById: readonly ChimpFamily[] = ['adult-female', 'adult-male', 'juvenile', 'infant'];
      const wired = createC3GpuPortrait({
        renderer,
        scene,
        ledger,
        rows,
        light: bridge,
        look,
        bust: id => binder.portraitBust(familyById[id % familyById.length]) as unknown as T.BufferGeometry | null,
        v2Bindings: id => binder.v2Bindings(familyById[id % familyById.length]),
      });
      const { canvas } = makeStubPortraitCanvas();
      const take = async (id: number, now: number) => {
        wired.portrait.request(id, canvas);
        wired.portrait.render(source, now, true);
        await new Promise(r => setTimeout(r, 0));
        wired.portrait.render(source, now + 16, true);
        await new Promise(r => setTimeout(r, 0));
      };

      // Draw female bust (id=0): verify compiled bust WGSL.
      await take(0, 1000);
      assert.equal(wired.portrait.usingBust, true, `${mode}/${bridgeName}: female bust drawn`);
      assert.equal(wired.portrait.stats.bustDraws, 1);
      assert.equal(wired.host.bustLedgerBytes(), portraitBustBytes(binder.portraitBust('adult-female') as unknown as T.BufferGeometry));
      assert.equal(compiledMeshes.length, 1);
      const bustBuild = compiledMeshes[0];
      assert.equal(bustBuild.mesh.name, 'chimp-portrait-bust');
      const vB = stageBindings(bustBuild.vertex);
      const fB = stageBindings(bustBuild.fragment);
      assert.equal(vB.samplers, 0, `${mode}/${bridgeName} bust: 0 vertex samplers`);
      assert.equal(vB.textures, 1, `${mode}/${bridgeName} bust: only row texture in vertex stage (0 morph textures)`);
      assert.equal(fB.samplers, expectedFragSamplers, `${mode}/${bridgeName} bust: exact ${expectedFragSamplers} frag samplers`);
      assert.equal(bustBuild.vertex.includes('chimpApplyMorph'), false, `${mode}/${bridgeName} bust: 0 morph loads`);
      const bustVertexInputs = [...bustBuild.vertex.matchAll(/@location\(\s*\d+\s*\)\s+([A-Za-z_]\w*)\s*:/g)].map(m => m[1]);
      assert.equal(bustVertexInputs.includes('tangent'), true, `${mode}/${bridgeName} bust: parsed WGSL vertex stage declares tangent input`);
      assert.ok(bustBuild.fragment.includes('chimpFibrePigment'), `${mode}/${bridgeName} bust: MIT guard-hair pigment`);
      assert.ok(bustBuild.fragment.includes('LD_GUARD_HAIR_FILM_DARKEN'), `${mode}/${bridgeName} bust: MIT wet-coat darkening`);
      assert.ok(bustBuild.fragment.includes('chimpNormalVariance') && bustBuild.fragment.includes('chimpSpecularAA'), `${mode}/${bridgeName} bust: forward SpecAA`);
      assert.ok(bustBuild.fragment.includes('LD_SPECULAR_AA_MOST'), `${mode}/${bridgeName} bust: SPECULAR_AA_MOST cap`);
      assert.deepEqual(reservedNames(bustBuild.vertex), []);
      assert.deepEqual(reservedNames(bustBuild.fragment), []);

      // Also verify full hero materials (body + hero still) emit valid WGSL with 0v / 4f (E1) or 0v / 5f (stub).
      const mats = createChimpMaterials(rows, rows, bridge, look, xray, false, femaleV2);
      const heroStill = createChimpStill(rows, bridge, look, femaleV2);
      const cam = new T.PerspectiveCamera(45, 1, 0.1, 100);
      const bodyOut = sb.build(heroMesh, scene, cam, mats.body);
      const stillOut = sb.build(heroMesh, scene, cam, heroStill);
      assert.equal(stageBindings(bodyOut.vertex).samplers, 0, `${mode}/${bridgeName} body: 0 vertex samplers`);
      assert.equal(stageBindings(bodyOut.fragment).samplers, expectedFragSamplers, `${mode}/${bridgeName} body: ${expectedFragSamplers} frag samplers`);
      assert.ok(bodyOut.vertex.includes('chimpApplyMorph'), `${mode}/${bridgeName} body: morph evaluation active`);
      assert.ok(bodyOut.fragment.includes('chimpFibrePigment'), `${mode}/${bridgeName} body: MIT guard-hair active`);
      assert.ok(bodyOut.fragment.includes('chimpSpecularAA'), `${mode}/${bridgeName} body: SpecAA active`);
      assert.equal(stageBindings(stillOut.vertex).samplers, 0, `${mode}/${bridgeName} hero still: 0 vertex samplers`);
      assert.equal(stageBindings(stillOut.fragment).samplers, expectedFragSamplers, `${mode}/${bridgeName} hero still: ${expectedFragSamplers} frag samplers`);
      assert.deepEqual(reservedNames(bodyOut.vertex), []);
      assert.deepEqual(reservedNames(bodyOut.fragment), []);
      mats.dispose();
      heroStill.dispose();

      // Teardown returns portrait-bust ledger row to exact 0 B.
      wired.dispose();
      assert.equal(wired.host.bustLedgerBytes(), 0, `${mode}/${bridgeName}: 0 B bust ledger after dispose`);
      assert.equal(ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW), undefined);
      heroGeo.dispose();
    }

    binder.dispose();
    env.manager.dispose();
  }

  owner.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Adversarial Ledger Controls: reserveBust refusal, bindBust rollback, >=6k/invalid fallback, family swaps & double-release

test('createC3PortraitHost adversarial ledger controls: reserveBust refusal, bindBust rollback, swaps, fenced retire & zero double-release', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 },
    uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) },
    uExposure: { value: 1 },
    uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();

  // Load real P1 busts across all 4 families + standalone bust.
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  assert.equal(binder.promoteAll(false), 4);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const juvBust = binder.portraitBust('juvenile') as unknown as T.BufferGeometry;
  const infantBust = binder.portraitBust('infant') as unknown as T.BufferGeometry;
  const standaloneBust = binder.standalonePortraitBust() as unknown as T.BufferGeometry;
  const bust6000 = makeSyntheticBust(PORTRAIT_BUST_MAX_VERTICES);
  const bust6001 = makeSyntheticBust(PORTRAIT_BUST_MAX_VERTICES + 1);
  const badNormBust = makeSyntheticBust(64, true);

  const lod0 = buildChimpGeometry(0.015).geometry;
  const makeHeroScene = () => {
    const scene = new T.Scene();
    const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
    heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);
    return { scene, heroMesh, heroGeo };
  };
  const makeStubRenderer = () => {
    let rt: T.RenderTarget | null = null;
    return {
      getRenderTarget: () => rt,
      setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0),
      getClearAlpha: () => 1,
      setClearColor() {},
      compileAsync: async () => {},
      render() {},
      readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;
  };

  // Control A: reserveBust refusal under tight ledger cap -> stats.refused & heroFallbacks, exact 0 B retained leak.
  {
    const { scene, heroGeo } = makeHeroScene();
    const heroBytes = portraitBustBytes(heroGeo);
    const maleBustBytes = portraitBustBytes(maleBust);
    // Hero mesh is already resident from the main frame; remaining headroom fits PORTRAIT_BYTES but NOT the bust.
    const tightCap = PORTRAIT_BYTES + heroBytes + Math.floor(maleBustBytes * 0.5);
    const ledger = createGpuLedger(tightCap);
    assert.equal(ledger.reserve('chimp-mesh:hero', heroBytes, 'char'), true);
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bindHeroMesh: () => true,
      bust: () => maleBust,
      v2Bindings: () => binder.v2Bindings('adult-male'),
    });
    const { canvas } = makeStubPortraitCanvas();
    wired.portrait.request(1, canvas);
    wired.portrait.render(source, 1000, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, 1016, true);
    await new Promise(r => setTimeout(r, 0));

    assert.equal(wired.portrait.usingBust, false, 'reserveBust refusal falls back to hero');
    assert.ok(wired.portrait.stats.refused >= 1, 'portrait.stats.refused incremented on reserveBust refusal');
    assert.ok(wired.host.stats.refused >= 1, 'host.stats.refused incremented on reserveBust refusal');
    assert.equal(wired.portrait.stats.heroFallbacks, 1, 'heroFallback drawn on reserveBust refusal');
    assert.equal(wired.host.bustLedgerBytes(), 0, '0 B retained in portrait-bust ledger row after refusal');
    assert.equal(wired.host.stats.reserves, 0);
    assert.equal(wired.host.stats.releases, 0);
    wired.dispose();
    heroGeo.dispose();
  }

  // Control B: bindBust returns false -> immediate releaseBust rollback & wrapper .dispose() (retireActiveBust).
  {
    const { scene, heroGeo } = makeHeroScene();
    const ledger = createGpuLedger(LEDGER_CAP.high);
    let wrapDisposed = 0;
    const seenWraps = new Set<T.BufferGeometry>();
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bust: () => femaleBust,
      v2Bindings: () => binder.v2Bindings('adult-female'),
      allowBustBind: (mesh) => {
        if (!seenWraps.has(mesh.geometry)) {
          seenWraps.add(mesh.geometry);
          mesh.geometry.addEventListener('dispose', () => { wrapDisposed++; });
        }
        return false;
      },
    });
    const { canvas } = makeStubPortraitCanvas();
    wired.portrait.request(2, canvas);
    wired.portrait.render(source, 1000, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, 1016, true);
    await new Promise(r => setTimeout(r, 0));

    assert.equal(wired.portrait.usingBust, false, 'bindBust refusal falls back to hero');
    assert.equal(wired.portrait.stats.heroFallbacks, 1);
    assert.ok(wrapDisposed >= 1, 'unused bust wrapper disposed immediately on bindBust refusal');
    assert.equal(wired.host.stats.reserves, wired.host.stats.releases, 'every reserveBust rolled back 1:1');
    assert.equal(wired.host.bustLedgerBytes(), 0, '0 B retained in portrait-bust after bindBust rollback');
    assert.equal(ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW), undefined);
    wired.dispose();
    heroGeo.dispose();
  }

  // Control C & D: multi-family bust swaps, repeated rebinds, invalid/>=6k fallbacks, fenced submit/retire, double-release guard.
  {
    const { scene, heroGeo } = makeHeroScene();
    const ledger = createGpuLedger(LEDGER_CAP.high);
    let currentBust: T.BufferGeometry | null = maleBust;
    let currentFam: ChimpFamily = 'adult-male';
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bust: () => currentBust,
      v2Bindings: () => binder.v2Bindings(currentFam),
    });
    const { canvas } = makeStubPortraitCanvas();
    const take = async (id: number, now: number) => {
      wired.portrait.request(id, canvas);
      wired.portrait.render(source, now, true);
      await new Promise(r => setTimeout(r, 0));
      wired.portrait.render(source, now + 16, true);
      await new Promise(r => setTimeout(r, 0));
    };

    let t = 1000;
    const sequence: readonly [ChimpFamily, T.BufferGeometry][] = [
      ['adult-male', maleBust],
      ['adult-male', maleBust], // repeated rebind of identical bust -> zero extra reserve/release or material rebuild
      ['adult-female', femaleBust],
      ['juvenile', juvBust],
      ['infant', infantBust],
      ['adult-male', standaloneBust],
    ];
    let firstBustMat: T.NodeMaterial | null = null;
    for (let i = 0; i < sequence.length; i++) {
      const [fam, b] = sequence[i];
      currentFam = fam;
      currentBust = b;
      ledger.submit(i + 1);
      await take(i + 1, t);
      t += 400;
      assert.equal(wired.portrait.usingBust, true, `step ${i} (${fam}) uses bust`);
      assert.equal(wired.host.bustLedgerBytes(), portraitBustBytes(b), `step ${i} (${fam}) exact bust bytes`);
      if (i === 0) firstBustMat = wired.host.bustMaterial;
      if (i === 1) assert.equal(wired.host.bustMaterial, firstBustMat, 'identical bust rebind reuses cached material');
      ledger.retire(i + 1);
    }

    // Invalid / >= 6,000 / missing busts fall back silently & retire portrait-bust to exact 0 B.
    for (const invalidBust of [null, bust6000, bust6001, badNormBust]) {
      currentBust = invalidBust;
      await take(99, t);
      t += 400;
      assert.equal(wired.portrait.usingBust, false);
      assert.equal(wired.host.bustLedgerBytes(), 0, 'portrait-bust returns to 0 B on fallback');
    }

    // Re-activate female bust, submit frame, dispose portrait & host, retire fence -> exact 0 B & zero double-release.
    currentFam = 'adult-female';
    currentBust = femaleBust;
    await take(100, t);
    assert.equal(wired.host.bustLedgerBytes(), portraitBustBytes(femaleBust));
    ledger.submit(50);
    wired.portrait.dispose();
    wired.portrait.dispose(); // idempotent second dispose
    wired.host.dispose();
    // Explicit adversarial double-release call after teardown must be a no-op.
    wired.host.releaseBust(portraitBustBytes(femaleBust));
    ledger.retire(50);

    assert.equal(wired.host.bustLedgerBytes(), 0, 'exact 0 B bust ledger balance after teardown');
    assert.equal(wired.host.portraitLedgerBytes(), 0, 'exact 0 B portrait target row after teardown');
    assert.equal(ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW), undefined);
    assert.equal(ledger.rows().get(PORTRAIT_LEDGER_ROW), undefined);
    assert.equal(ledger.pending(), 0, 'zero fenced pending bytes after retire');
    assert.equal(wired.host.pendingDisposals(), 0, 'all fenced disposals drained after retire');
    assert.equal(wired.host.stats.reserves, wired.host.stats.releases, '1:1 reserve/release parity');
    assert.ok(wired.host.stats.doubleReleasesPrevented >= 1, 'adversarial double-release blocked');

    heroGeo.dispose();
  }

  lod0.dispose();
  bust6000.dispose();
  bust6001.dispose();
  badNormBust.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// 4. AU26 Calibration (0.335 rad parity), Safe Normalization, MIT Lookdev, & GP-1 Zero-Allocation Stress

test('AU26 0.335 rad calibration, safe normal/tangent normalization, MIT lookdev & 0 B steady-state update loops (GP-1)', async () => {
  // 1) AU26 rig-binding calibration parity (0.335 / 0.70).
  assert.equal(JAW_OPEN_MAX, 0.335);
  assert.equal(AU26_SCULPT_MAX, 0.70);
  assert.ok(Math.abs(AU26_RIG_SCALE - 0.335 / 0.70) < 1e-12);
  assert.equal(SPECULAR_AA_MOST, LOOKDEV.specularAA.most);
  assert.equal(SPECULAR_AA_MOST, 0.18);

  // 2) Safe normalization on zero, subnormal, NaN, Infinity normals & tangents.
  const nBuf = new Float32Array([
    0, 0, 0,
    1e-9, 0, 0,
    Number.NaN, 1, 0,
    Number.POSITIVE_INFINITY, 0, 0,
    3, 4, 0,
  ]);
  for (let i = 0; i < 5; i++) safeNormalize3At(nBuf, i * 3, 0, 1, 0);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual([nBuf[i * 3], nBuf[i * 3 + 1], nBuf[i * 3 + 2]], [0, 1, 0], `degenerate normal ${i} falls back cleanly`);
  }
  assert.ok(Math.abs(nBuf[12] - 0.6) < 1e-6 && Math.abs(nBuf[13] - 0.8) < 1e-6 && nBuf[14] === 0);

  const tBuf = new Float32Array([
    0, 0, 0, -1,
    Number.NaN, 0, 0, 1,
    0, 3, 4, -0.25,
    0, 3, 4, 0.75,
  ]);
  for (let i = 0; i < 4; i++) safeNormalizeTangent4At(tBuf, i * 4);
  assert.deepEqual(Array.from(tBuf.slice(0, 4)), [1, 0, 0, 1], 'zero tangent falls back to (1,0,0,1)');
  assert.deepEqual(Array.from(tBuf.slice(4, 8)), [1, 0, 0, 1], 'NaN tangent falls back to (1,0,0,1)');
  assert.ok(Math.abs(tBuf[9] - 0.6) < 1e-6 && Math.abs(tBuf[10] - 0.8) < 1e-6 && tBuf[11] === -1);
  assert.ok(Math.abs(tBuf[13] - 0.6) < 1e-6 && Math.abs(tBuf[14] - 0.8) < 1e-6 && tBuf[15] === 1);

  // 3) MIT lookdev unified CPU evaluator matches individual reference functions.
  const ldIn = new Float64Array(C3_LOOKDEV_IN_SIZE);
  const ldOut = new Float64Array(C3_LOOKDEV_OUT_SIZE);
  ldIn[C3_LOOKDEV_IN.wet] = 0.72;
  ldIn[C3_LOOKDEV_IN.nv] = 0.25;
  ldIn[C3_LOOKDEV_IN.ht] = -0.04;
  ldIn[C3_LOOKDEV_IN.coatR] = 0.08;
  ldIn[C3_LOOKDEV_IN.coatG] = 0.06;
  ldIn[C3_LOOKDEV_IN.coatB] = 0.045;
  ldIn[C3_LOOKDEV_IN.rough] = 0.22;
  ldIn[C3_LOOKDEV_IN.normalVar] = 0.14;
  ldIn[C3_LOOKDEV_IN.silWeight] = 0.9;
  evaluateC3LookdevAt(ldIn, ldOut);
  const refWet = wetPelageState(0.72, 0.25, new Float64Array(6));
  const refSheen = guardHairSheen(-0.04, refWet[4], new Float64Array(2));
  const refPig = fibrePigment(0.08, 0.06, 0.045, refWet[4], new Float64Array(3));
  const refAA = specularAARoughness(0.22, 0.14, 0.9);
  assert.equal(ldOut[C3_LOOKDEV_OUT.clumpAmt], refWet[0]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.sheenAmt], refWet[1]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.loftScale], refWet[2]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.filmAlbedoScale], refWet[3]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.beta], refWet[4]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.wetFresnel], refWet[5]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.broadLobe], refSheen[0]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.glintLobe], refSheen[1]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.sigmaR], refPig[0]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.sigmaG], refPig[1]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.sigmaB], refPig[2]);
  assert.equal(ldOut[C3_LOOKDEV_OUT.aaRough], refAA);

  // 4) Load real P1 assets into C3HeroBinder & verify AU26 + zero-allocation hot update loops (GP-1).
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  assert.equal(binder.promoteAll(false), 4);
  binder.step(V2_TIER_DISSOLVE_S);

  const femaleAsset = binder.active('adult-female')!;
  if (femaleAsset.kind !== 'v2' || !femaleAsset.morphs) assert.fail('female v2 morph bank expected');
  const pose = new Float32Array(POSE_SIZE);
  const extraDrive = createFaceDrive();
  const rowData = new Float32Array(2 * ROW_TEXELS * 4);
  const facsOut = createFACS();
  const au26Out = new Float32Array(1);
  pose[PI.mouth] = 1.0;
  pose[PI.grin] = 0.8;
  pose[PI.funnel] = 0.4;
  binder.writeFaceFromPose(pose, rowData, 0, extraDrive);
  facsOut[FACS.jawDrop] = 1.0;
  binder.writeAU26WeightAt(facsOut, au26Out, 0, 'adult-female');
  assert.ok(Math.abs(au26Out[0] * AU26_SCULPT_MAX - JAW_OPEN_MAX) < 1e-6, 'AU26 scales 1.0 to exact 0.335 rad parity');

  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const hotFacsAndBindStep = (i: number) => {
    pose[PI.mouth] = (i & 31) / 31;
    pose[PI.grin] = ((i >> 3) & 15) / 15;
    pose[PI.funnel] = ((i >> 5) & 7) / 7;
    binder.writeFaceFromPose(pose, rowData, 0, extraDrive);
    facsOut[FACS.jawDrop] = pose[PI.mouth];
    binder.writeAU26WeightAt(facsOut, au26Out, 0, 'adult-female');
    binder.v2Bindings('adult-female');
    binder.bustBindings('adult-female', femaleBust);
    binder.step(0.016);
    ldIn[C3_LOOKDEV_IN.wet] = (i & 63) / 63;
    evaluateC3LookdevAt(ldIn, ldOut);
    safeNormalize3At(nBuf, 12, 0, 1, 0);
    safeNormalizeTangent4At(tBuf, 8);
  };
  const hotDelta = marginalAllocated(hotFacsAndBindStep, 10000, 30000, 10000);
  assert.ok(Number.isFinite(hotDelta), `hot FACS/binder/lookdev loop triggered GC (delta=${hotDelta})`);
  assert.ok(hotDelta <= 256, `hot FACS/binder/lookdev marginal alloc across +20k calls: ${hotDelta} B`);

  // Multi-part CPU morph evaluation on REAL 19,547-vertex female GLB morph bank: 0 GCs, <= 256 B drift.
  const basePos = femaleAsset.geometry.getAttribute('position').array as Float32Array;
  const baseNrm = femaleAsset.geometry.getAttribute('normal').array as Float32Array;
  const outPos = new Float32Array(basePos.length);
  const outNrm = new Float32Array(baseNrm.length);
  const p2yOffset = (0 * ROW_TEXELS + ROW.P2) * 4 + 1;
  facsOut[FACS.lipFunnel] = 0.65;
  facsOut[FACS.tongueProtrude] = 0.5;
  const morphStep = (i: number) => {
    rowData[p2yOffset] = (i & 31) / 31;
    binder.evaluateFamilyMorphs('adult-female', facsOut, rowData, 0, basePos, baseNrm, outPos, outNrm);
  };
  const morphDelta = marginalAllocated(morphStep, 1000, 3000, 2000);
  assert.ok(Number.isFinite(morphDelta), `real female morph loop triggered GC (delta=${morphDelta})`);
  assert.ok(morphDelta <= 256, `real female morph marginal alloc across +2000 calls: ${morphDelta} B`);

  // Steady-state C3PortraitHost.bindBust rebind loop: 0 GCs, <= 256 B marginal allocation.
  const owner = new Owner();
  const rowsTex = owner.own(new T.DataTexture(rowData, ROW_TEXELS, 2, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.3 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const scene = new T.Scene();
  const host = createC3PortraitHost({
    renderer: {} as PortraitRenderer,
    scene,
    ledger,
    rows: rowsTex,
    light: stub.light,
    look,
    bust: () => femaleBust,
    v2Bindings: () => binder.v2Bindings('adult-female'),
  });
  assert.equal(host.reserveBust(portraitBustBytes(femaleBust)), true);
  const wrapGeo = new T.BufferGeometry();
  for (const [k, a] of Object.entries(femaleBust.attributes)) wrapGeo.setAttribute(k, a);
  wrapGeo.setIndex(femaleBust.getIndex());
  const bustMesh = new T.Mesh(wrapGeo, new T.NodeMaterial());
  assert.equal(host.bindBust(bustMesh, femaleBust), true);
  const bindBustStep = () => { host.bindBust(bustMesh, femaleBust); };
  const bindDelta = marginalAllocated(bindBustStep, 10000, 30000, 10000);
  assert.ok(Number.isFinite(bindDelta), `steady bindBust loop triggered GC (delta=${bindDelta})`);
  assert.ok(bindDelta <= 256, `steady bindBust marginal alloc across +20k calls: ${bindDelta} B`);

  host.dispose();
  assert.equal(host.bustLedgerBytes(), 0);
  wrapGeo.dispose();
  (bustMesh.material as T.Material).dispose();
  owner.dispose();
  binder.dispose();
  env.manager.dispose();
});

// Sanity check that familyHeroAssetId & familyLod0AssetId match manifest conventions.
test('C3 asset ID helpers cover all 4 families + standalone bust', () => {
  assert.equal(CHIMP_FAMILIES.length, 4);
  for (const fam of CHIMP_FAMILIES) {
    assert.equal(familyHeroAssetId(fam), `chimp/${fam}/lod3`);
    assert.equal(familyLod0AssetId(fam), `chimp/${fam}/lod0`);
  }
  assert.equal(PORTRAIT_BUST_ASSET_ID, 'chimp/portrait-bust');
});

// ---------------------------------------------------------------------------------------------------------------
// 5. R1 Audit Regressions (All 6 Blockers from review-w3-c3e-astra-high.md)

function mutateGlbJson(glb: Buffer, mutate: (json: Record<string, unknown>) => void): ArrayBuffer {
  const copy = Buffer.from(glb);
  const jsonLen = copy.readUInt32LE(12);
  const jsonType = copy.readUInt32LE(16);
  assert.equal(jsonType, 0x4e4f534a, 'expected JSON chunk');
  const rawStr = copy.subarray(20, 20 + jsonLen).toString('utf8');
  const parsed = JSON.parse(rawStr) as Record<string, unknown>;
  mutate(parsed);
  const nextStr = JSON.stringify(parsed);
  const nextBuf = Buffer.from(nextStr, 'utf8');
  assert.ok(nextBuf.length <= jsonLen, `mutated JSON (${nextBuf.length} B) must fit inside original chunk (${jsonLen} B)`);
  nextBuf.copy(copy, 20);
  copy.fill(0x20, 20 + nextBuf.length, 20 + jsonLen);
  return Uint8Array.from(copy).buffer;
}

test('R1 Fix 1: throwing allowBustBind and throwing host.bindBust roll back atomically to hero fallback with 0 B bust leak before teardown', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  const makeHeroScene = () => {
    const scene = new T.Scene();
    const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
    heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
    heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);
    return { scene, heroGeo };
  };
  const makeStubRenderer = () => {
    let rt: T.RenderTarget | null = null;
    return {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;
  };

  // 1A: Throwing allowBustBind gate inside createC3GpuPortrait.
  {
    const { scene, heroGeo } = makeHeroScene();
    const ledger = createGpuLedger(LEDGER_CAP.high);
    let wrapDisposed = 0;
    const seen = new Set<T.BufferGeometry>();
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bust: () => femaleBust,
      v2Bindings: () => binder.v2Bindings('adult-female'),
      allowBustBind: (mesh) => {
        if (!seen.has(mesh.geometry)) {
          seen.add(mesh.geometry);
          mesh.geometry.addEventListener('dispose', () => { wrapDisposed++; });
        }
        throw new Error('simulated allowBustBind throw');
      },
    });
    const { canvas } = makeStubPortraitCanvas();
    assert.doesNotThrow(() => {
      wired.portrait.request(1, canvas);
      wired.portrait.render(source, 1000, true);
    });
    await new Promise(r => setTimeout(r, 0));
    assert.doesNotThrow(() => {
      wired.portrait.render(source, 1016, true);
    });
    await new Promise(r => setTimeout(r, 0));

    // Must already be 0 B live BEFORE teardown, with hero fallback rendered!
    assert.equal(wired.portrait.usingBust, false);
    assert.equal(wired.portrait.stats.heroFallbacks, 1);
    assert.ok(wired.portrait.stats.refused >= 1);
    assert.ok(wired.host.stats.bustBindRefusals >= 1);
    assert.equal(wired.host.bustLedgerBytes(), 0, '0 B bust leak BEFORE teardown on allowBustBind throw');
    assert.equal(wired.host.stats.reserves, wired.host.stats.releases, '1:1 reserve/release rollback');
    assert.ok(wrapDisposed >= 1, 'unused wrapper disposed immediately on throw');

    wired.dispose();
    heroGeo.dispose();
  }

  // 1B: Throwing host.bindBust directly on createGpuPortrait.
  {
    const { scene, heroGeo } = makeHeroScene();
    let reserves = 0, releases = 0, heroBinds = 0, wrapDisposed = 0;
    const seen = new Set<T.BufferGeometry>();
    const portrait = createGpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      bind: () => { heroBinds++; return true; },
      bindBust: (mesh) => {
        if (!seen.has(mesh.geometry)) {
          seen.add(mesh.geometry);
          mesh.geometry.addEventListener('dispose', () => { wrapDisposed++; });
        }
        throw new Error('simulated host.bindBust throw');
      },
      reserve: () => true,
      bust: () => femaleBust,
      reserveBust: () => { reserves++; return true; },
      releaseBust: () => { releases++; },
    });
    const { canvas } = makeStubPortraitCanvas();
    assert.doesNotThrow(() => {
      portrait.request(1, canvas);
      portrait.render(source, 1000, true);
    });
    await new Promise(r => setTimeout(r, 0));
    assert.doesNotThrow(() => {
      portrait.render(source, 1016, true);
    });
    await new Promise(r => setTimeout(r, 0));

    assert.equal(portrait.usingBust, false);
    assert.equal(portrait.stats.heroFallbacks, 1);
    assert.ok(portrait.stats.refused >= 1);
    assert.ok(heroBinds >= 1);
    assert.equal(reserves, releases, 'throwing host.bindBust released reservation before teardown');
    assert.ok(wrapDisposed >= 1, 'throwing host.bindBust disposed unused wrapper immediately');
    portrait.dispose();
    heroGeo.dispose();
  }

  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R1 Fix 2: portraitBustBytes matches exact WebGPU device descriptors (Uint16->Uint32 widening invariant) with 0 shortfalls under narrow cap', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  // Independently verify exact device descriptor bytes for all 5 P1 R4 busts:
  // interleaved body 26*4 + uv 2*4 + aPart 1*4 + tangent 4*4 = 132 B/v, plus widened Uint32 index 4 B/idx.
  const expectedDeviceBytes: readonly [string, T.BufferGeometry, number, number, number][] = [
    ['adult-male', binder.portraitBust('adult-male') as unknown as T.BufferGeometry, 3657, 11274, 527820],
    ['adult-female', binder.portraitBust('adult-female') as unknown as T.BufferGeometry, 3657, 11286, 527868],
    ['juvenile', binder.portraitBust('juvenile') as unknown as T.BufferGeometry, 2557, 6183, 362256],
    ['infant', binder.portraitBust('infant') as unknown as T.BufferGeometry, 1992, 4503, 280956],
    ['standalone', binder.standalonePortraitBust() as unknown as T.BufferGeometry, 5262, 18594, 768960],
  ];
  for (const [label, bust, expVerts, expIndices, expected] of expectedDeviceBytes) {
    const verts = bust.getAttribute('position').count;
    const indices = bust.getIndex()!.count;
    assert.equal(verts, expVerts, `${label}: distinct vertex count`);
    assert.equal(indices, expIndices, `${label}: index count`);
    const independent = verts * (26 * 4 + 2 * 4 + 1 * 4 + 4 * 4) + indices * 4;
    assert.equal(independent, expected, `${label}: independent device math (132 B/v + 4 B/idx)`);
    assert.equal(portraitBustBytes(bust), expected, `${label}: portraitBustBytes matches exact WebGPU device size`);
  }

  // Simulate Three WebGPUAttributeUtils widening index from Uint16Array -> Uint32Array in place: size stays invariant!
  const femaleClone = (binder.portraitBust('adult-female') as unknown as T.BufferGeometry).clone();
  const beforeWiden = portraitBustBytes(femaleClone);
  const oldIdx = femaleClone.getIndex()!;
  assert.ok(oldIdx.array instanceof Uint16Array, 'source bust starts with Uint16 index');
  (oldIdx as { array: ArrayBufferView }).array = Uint32Array.from(oldIdx.array as Uint16Array);
  const afterWiden = portraitBustBytes(femaleClone);
  assert.equal(beforeWiden, 527868);
  assert.equal(afterWiden, beforeWiden, 'portraitBustBytes is invariant across Uint16 -> Uint32 widening');
  femaleClone.dispose();

  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const exactFemaleBytes = portraitBustBytes(femaleBust);
  const lod0 = buildChimpGeometry(0.015).geometry;
  const makeStubRenderer = () => {
    let rt: T.RenderTarget | null = null;
    return {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;
  };
  const makeHeroScene = () => {
    const scene = new T.Scene();
    const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
    heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
    heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);
    return { scene, heroGeo };
  };

  // Narrow cap = PORTRAIT_BYTES + exactFemaleBytes -> succeeds with 0 shortfall callbacks when device buffers upload!
  {
    const { scene, heroGeo } = makeHeroScene();
    const ledger = createGpuLedger(PORTRAIT_BYTES + exactFemaleBytes);
    const shortfalls: string[] = [];
    ledger.onShortfall((name, bytes) => shortfalls.push(`${name}:${bytes}`));
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bindHeroMesh: () => true,
      bust: () => femaleBust,
      v2Bindings: () => binder.v2Bindings('adult-female'),
    });
    const { canvas } = makeStubPortraitCanvas();
    wired.portrait.request(1, canvas);
    wired.portrait.render(source, 1000, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, 1016, true);
    await new Promise(r => setTimeout(r, 0));

    assert.equal(wired.portrait.usingBust, true);
    // Simulate tapped WebGPU device allocations matching the 4 buffers (packed body + uv + aPart + Uint32 index).
    const verts = femaleBust.getAttribute('position').count;
    const indices = femaleBust.getIndex()!.count;
    const t0 = ledger.created(PORTRAIT_BUST_LEDGER_ROW, 'char', verts * 26 * 4);
    const t1 = ledger.created(PORTRAIT_BUST_LEDGER_ROW, 'char', verts * 8);
    const t2 = ledger.created(PORTRAIT_BUST_LEDGER_ROW, 'char', verts * 4);
    const t3 = ledger.created(PORTRAIT_BUST_LEDGER_ROW, 'char', indices * 4);
    assert.deepEqual(shortfalls, [], 'zero shortfalls on exact narrow cap');
    assert.ok(ledger.used() <= ledger.capBytes, `used ${ledger.used()} <= cap ${ledger.capBytes}`);
    ledger.destroyed(t0); ledger.destroyed(t1); ledger.destroyed(t2); ledger.destroyed(t3);
    wired.dispose();
    heroGeo.dispose();
  }

  // Narrow cap = PORTRAIT_BYTES + exactFemaleBytes - 1 -> cleanly refused, hero fallback, 0 B bust leak!
  {
    const { scene, heroGeo } = makeHeroScene();
    const ledger = createGpuLedger(PORTRAIT_BYTES + exactFemaleBytes - 1);
    const wired = createC3GpuPortrait({
      renderer: makeStubRenderer(),
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bindHeroMesh: () => true,
      bust: () => femaleBust,
      v2Bindings: () => binder.v2Bindings('adult-female'),
    });
    const { canvas } = makeStubPortraitCanvas();
    wired.portrait.request(1, canvas);
    wired.portrait.render(source, 1000, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, 1016, true);
    await new Promise(r => setTimeout(r, 0));

    assert.equal(wired.portrait.usingBust, false, 'exactFemaleBytes - 1 refused cleanly');
    assert.equal(wired.portrait.stats.heroFallbacks, 1);
    assert.ok(wired.portrait.stats.refused >= 1);
    assert.equal(wired.host.bustLedgerBytes(), 0);
    wired.dispose();
    heroGeo.dispose();
  }

  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R1 Fix 3 & 4: fenced disposal order across 5 draws + host target release + token-scoped releaseBust against delayed duplicates', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const juvBust = binder.portraitBust('juvenile') as unknown as T.BufferGeometry;
  const infantBust = binder.portraitBust('infant') as unknown as T.BufferGeometry;
  const standaloneBust = binder.standalonePortraitBust() as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  // Part A: 5 sequential draws with withheld retire(1..5) until AFTER double teardown.
  {
    const scene = new T.Scene();
    const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
    heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
    heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);

    const ledger = createGpuLedger(LEDGER_CAP.high);
    let rt: T.RenderTarget | null = null;
    const renderer = {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;

    const draws: readonly [string, ChimpFamily, T.BufferGeometry][] = [
      ['male', 'adult-male', maleBust],
      ['female', 'adult-female', femaleBust],
      ['juvenile', 'juvenile', juvBust],
      ['infant', 'infant', infantBust],
      ['standalone', 'adult-male', standaloneBust],
    ];
    let currentBust: T.BufferGeometry = maleBust;
    let currentFam: ChimpFamily = 'adult-male';
    const disposedWraps: string[] = [];
    let bufferDestroys = 0;
    const trackedWraps = new Set<T.BufferGeometry>();

    const wired = createC3GpuPortrait({
      renderer,
      scene,
      ledger,
      rows,
      light: stub.light,
      look,
      bindHeroMesh: () => true,
      bust: () => currentBust,
      v2Bindings: () => binder.v2Bindings(currentFam),
      allowBustBind: (mesh) => {
        const wrap = mesh.geometry;
        if (!trackedWraps.has(wrap)) {
          trackedWraps.add(wrap);
          const tag = draws.find(d => d[2] === currentBust)?.[0] ?? 'unknown';
          wrap.addEventListener('dispose', () => {
            disposedWraps.push(tag);
            // Count live GPU attributes still attached (packed body, uv, aPart, index -> 4 per bust; aSlot/aLodFade must be detached).
            assert.equal(wrap.getAttribute('aSlot'), undefined, 'borrowed hero aSlot detached before dispose');
            assert.equal(wrap.getAttribute('aLodFade'), undefined, 'borrowed hero aLodFade detached before dispose');
            const holders = new Set<object>();
            for (const a of Object.values(wrap.attributes)) {
              const h = (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
                ? (a as T.InterleavedBufferAttribute).data
                : a;
              holders.add(h);
            }
            if (wrap.getIndex()) holders.add(wrap.getIndex()!);
            bufferDestroys += holders.size;
          });
        }
        return true;
      },
    });
    const { canvas } = makeStubPortraitCanvas();
    const take = async (id: number, now: number) => {
      wired.portrait.request(id, canvas);
      wired.portrait.render(source, now, true);
      await new Promise(r => setTimeout(r, 0));
      wired.portrait.render(source, now + 16, true);
      await new Promise(r => setTimeout(r, 0));
    };

    let t = 1000;
    let targetDisposed = 0;
    let bustMatDisposed = 0;
    for (let i = 0; i < draws.length; i++) {
      currentFam = draws[i][1];
      currentBust = draws[i][2];
      await take(i + 1, t);
      if (i === 0) {
        wired.portrait.target!.addEventListener('dispose', () => { targetDisposed++; });
        wired.host.bustMaterial!.addEventListener('dispose', () => { bustMatDisposed++; });
      }
      // Submit frame serial i+1 AFTER draw (matching real frame submission) without retiring yet!
      ledger.submit(i + 1);
      t += 400;
    }

    // Double teardown BEFORE any retire(serial) -> ZERO wrapper disposals, ZERO buffer destroys, ZERO target/material disposals!
    wired.portrait.dispose();
    wired.portrait.dispose();
    wired.host.dispose();
    wired.host.dispose();

    assert.deepEqual(disposedWraps, [], '0 wrapper disposals before retire(1)');
    assert.equal(bufferDestroys, 0, '0 GPU buffer destroys before retire(1)');
    assert.equal(targetDisposed, 0, '0 target disposals before retire(5)');
    assert.equal(bustMatDisposed, 0, '0 material disposals before retire(5)');
    assert.equal(wired.host.bustLedgerBytes(), 0, 'bust row released');
    assert.equal(wired.host.portraitLedgerBytes(), 0, 'host portrait target row (2,004,864 B) released');

    // Step retire(1..5): each wrapper disposes ONCE in exact completion order (5 holders/bust: packed, uv, aPart, tangent, index)!
    ledger.retire(1);
    assert.deepEqual(disposedWraps, ['male']);
    assert.equal(bufferDestroys, 5);
    ledger.retire(2);
    assert.deepEqual(disposedWraps, ['male', 'female']);
    assert.equal(bufferDestroys, 10);
    ledger.retire(3);
    assert.deepEqual(disposedWraps, ['male', 'female', 'juvenile']);
    assert.equal(bufferDestroys, 15);
    ledger.retire(4);
    assert.deepEqual(disposedWraps, ['male', 'female', 'juvenile', 'infant']);
    assert.equal(bufferDestroys, 20);
    assert.equal(targetDisposed, 0);
    ledger.retire(5);
    assert.deepEqual(disposedWraps, ['male', 'female', 'juvenile', 'infant', 'standalone']);
    assert.equal(bufferDestroys, 25);
    assert.equal(targetDisposed, 1, 'portrait target disposed once on retire(5)');
    assert.equal(bustMatDisposed, 1, 'bust material disposed once on retire(5)');
    assert.equal(wired.host.pendingDisposals(), 0);
    assert.equal(ledger.pending(), 0);
    assert.equal(ledger.usedBy('char'), 0, '0 B char ledger balance after retire(5)');

    // Repeated retire(5) is a strict no-op.
    ledger.retire(5);
    assert.equal(disposedWraps.length, 5);
    assert.equal(bufferDestroys, 25);
    assert.equal(targetDisposed, 1);
    heroGeo.dispose();
  }

  // Part B (Fix 4): Token-scoped & byte-guarded releaseBust ignores delayed duplicates across unequal AND equal-sized swaps!
  {
    const scene = new T.Scene();
    const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
    heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
    heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);
    const ledger = createGpuLedger(LEDGER_CAP.high);
    let rt: T.RenderTarget | null = null;
    const renderer = {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;

    let currentBust: T.BufferGeometry = maleBust;
    const wired = createC3GpuPortrait({
      renderer, scene, ledger, rows, light: stub.light, look,
      bindHeroMesh: () => true,
      bust: () => currentBust,
      v2Bindings: () => binder.v2Bindings('adult-male'),
    });
    const { canvas } = makeStubPortraitCanvas();
    const take = async (id: number, now: number) => {
      wired.portrait.request(id, canvas);
      wired.portrait.render(source, now, true);
      await new Promise(r => setTimeout(r, 0));
      wired.portrait.render(source, now + 16, true);
      await new Promise(r => setTimeout(r, 0));
    };

    // Draw male (329,364 B), then replace with female (330,364 B).
    await take(1, 1000);
    const maleBytes = portraitBustBytes(maleBust);
    const maleToken = wired.host.activeBustToken;
    assert.ok(maleToken > 0);
    assert.equal(wired.host.bustLedgerBytes(), maleBytes);

    currentBust = femaleBust;
    await take(2, 1500);
    const femaleBytes = portraitBustBytes(femaleBust);
    const femaleToken = wired.host.activeBustToken;
    assert.notEqual(femaleToken, maleToken);
    assert.equal(wired.host.bustLedgerBytes(), femaleBytes);

    // Delayed duplicate release of male (by bytes alone, by bytes+staleToken, or by femaleBytes+staleToken) MUST NOT touch female!
    wired.host.releaseBust(maleBytes);
    wired.host.releaseBust(maleBytes, maleToken);
    wired.host.releaseBust(femaleBytes, maleToken);
    assert.equal(wired.host.bustLedgerBytes(), femaleBytes, 'live female row preserved against stale male releases');
    assert.equal(wired.portrait.usingBust, true);

    // Swap to an independent equal-sized cloned male bust (527,820 B == maleBytes, new token!).
    const equalSizedMaleClone = maleBust.clone();
    currentBust = equalSizedMaleClone;
    await take(3, 2000);
    const cloneToken = wired.host.activeBustToken;
    assert.equal(portraitBustBytes(equalSizedMaleClone), maleBytes);
    assert.notEqual(cloneToken, maleToken);
    assert.equal(wired.host.bustLedgerBytes(), maleBytes);

    // Delayed male release with IDENTICAL byte size (both with stale token and tokenless) MUST NOT free live clone row!
    wired.host.releaseBust(maleBytes, maleToken);
    wired.host.releaseBust(maleBytes);
    assert.equal(wired.host.bustLedgerBytes(), maleBytes, 'equal-sized live clone row protected by ownership token');
    assert.ok(wired.host.stats.staleReleasesIgnored >= 5);

    wired.dispose();
    equalSizedMaleClone.dispose();
    assert.equal(wired.host.bustLedgerBytes(), 0);
    assert.equal(wired.host.portraitLedgerBytes(), 0);
    heroGeo.dispose();
  }

  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R1 Fix 5: reject unnormalized integer base/morph POSITION and family metadata/key mismatches on byte-preserved mutated GLBs', async () => {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const manifest = JSON.parse(readPublic('assets/manifest.json').toString('utf8')) as AssetManifest;
  const femL3Entry = manifest.entries.find(e => e.id === familyHeroAssetId('adult-female'))!;
  const femL0Entry = manifest.entries.find(e => e.id === familyLod0AssetId('adult-female'))!;
  const femL3Raw = readPublic(femL3Entry.file);
  const femL0Raw = readPublic(femL0Entry.file);

  // 5A: Removing `normalized: true` from female body POSITION accessor -> rejected (never inflates to Y = 20,084 m).
  const unnormBaseGlb = mutateGlbJson(femL3Raw, json => {
    const meshes = json.meshes as { name: string; primitives: { attributes: { POSITION: number } }[] }[];
    const bodyMesh = meshes.find(m => m.name === 'body')!;
    const accIdx = bodyMesh.primitives[0].attributes.POSITION;
    const accessors = json.accessors as { normalized?: boolean }[];
    delete accessors[accIdx].normalized;
  });
  assert.equal(unnormBaseGlb.byteLength, femL3Raw.byteLength, 'byte-preserved mutated GLB');
  const unnormBaseScene = await loader.parseAsync(unnormBaseGlb, '');
  assert.throws(
    () => parseHeroFamilyScene(unnormBaseScene.scene, 'adult-female', femL3Entry.id, unnormBaseGlb.byteLength),
    /normalized: true/i,
    'unnormalized integer base POSITION rejected',
  );

  // 5B: Removing `normalized: true` from a morph target POSITION accessor -> rejected.
  const unnormMorphGlb = mutateGlbJson(femL3Raw, json => {
    const meshes = json.meshes as { name: string; primitives: { targets?: { POSITION: number }[] }[] }[];
    const faceMesh = meshes.find(m => m.name === 'face')!;
    const accIdx = faceMesh.primitives[0].targets![0].POSITION;
    const accessors = json.accessors as { normalized?: boolean }[];
    delete accessors[accIdx].normalized;
  });
  const unnormMorphScene = await loader.parseAsync(unnormMorphGlb, '');
  assert.throws(
    () => parseHeroFamilyScene(unnormMorphScene.scene, 'adult-female', femL3Entry.id, unnormMorphGlb.byteLength),
    /normalized: true/i,
    'unnormalized integer morph POSITION rejected',
  );

  // 5C: Contradictory family ID (id=3 infant under chimp/adult-female/lod3) & out-of-range id=999 & name/id conflict -> all rejected.
  const wrongIdGlb = mutateGlbJson(femL3Raw, json => {
    const nodes = json.nodes as { extras?: { chimpbench?: { family?: { id?: number; name?: string } } } }[];
    nodes[0].extras!.chimpbench!.family!.id = 3;
    delete nodes[0].extras!.chimpbench!.family!.name;
  });
  const wrongIdScene = await loader.parseAsync(wrongIdGlb, '');
  assert.throws(
    () => parseHeroFamilyScene(wrongIdScene.scene, 'adult-female', femL3Entry.id, wrongIdGlb.byteLength),
    /mismatches fetched asset/i,
    'infant-labelled GLB under female key rejected',
  );

  const badIdGlb = mutateGlbJson(femL3Raw, json => {
    const nodes = json.nodes as { extras?: { chimpbench?: { family?: { id?: number; name?: string } } } }[];
    nodes[0].extras!.chimpbench!.family!.id = 999;
    delete nodes[0].extras!.chimpbench!.family!.name;
  });
  const badIdScene = await loader.parseAsync(badIdGlb, '');
  assert.throws(
    () => parseHeroFamilyScene(badIdScene.scene, 'adult-female', femL3Entry.id, badIdGlb.byteLength),
    /invalid extras\.family\.id/i,
    'out-of-range family ID 999 rejected',
  );

  const conflictGlb = mutateGlbJson(femL3Raw, json => {
    const nodes = json.nodes as { extras?: { chimpbench?: { family?: { id?: number; name?: string } } } }[];
    nodes[0].extras!.chimpbench!.family!.id = 0;
    nodes[0].extras!.chimpbench!.family!.name = 'adult-female';
  });
  const conflictScene = await loader.parseAsync(conflictGlb, '');
  assert.throws(
    () => parseHeroFamilyScene(conflictScene.scene, 'adult-female', femL3Entry.id, conflictGlb.byteLength),
    /disagrees with extras\.family\.id/i,
    'conflicting family name/id rejected',
  );

  // 5D: Through ArtAssetManager + createC3HeroBinder: corrupted female LOD3 & mismatched female LOD0 are rejected
  // before queueing or registering bust, while intentional borrowed adult-male fallback succeeds cleanly!
  const wrongLod0Glb = mutateGlbJson(femL0Raw, json => {
    const nodes = json.nodes as { extras?: { chimpbench?: { family?: { id?: number; name?: string } } } }[];
    nodes[0].extras!.chimpbench!.family!.id = 3;
  });
  const io: AssetIO = {
    now: () => performance.now(),
    async load(url) {
      if (url.endsWith(femL3Entry.file)) return wrongIdGlb.slice(0);
      if (url.endsWith(femL0Entry.file)) return wrongLod0Glb.slice(0);
      const buf = readPublic(url);
      return Uint8Array.from(buf).buffer;
    },
    async decode(kind, bytes, entry, colorSpace) {
      if (kind === 'glb') {
        const gltf = await loader.parseAsync(bytes, '');
        return { scene: gltf.scene, byteLength: bytes.byteLength };
      }
      const w = entry.id.includes('diffusion') ? 128 : 16;
      const h = entry.id.includes('diffusion') ? 64 : 16;
      const tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
      tex.colorSpace = colorSpace;
      return tex;
    },
    gpuBytes: () => 4096,
    upload() {},
    discard(_k, v) { if (v && typeof (v as { dispose?: () => void }).dispose === 'function') (v as { dispose: () => void }).dispose(); },
  };
  const mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io, root: '/' });
  mgr.init('/assets/manifest.json');
  const binder = createC3HeroBinder({ assets: mgr, compression: { bc: false, etc2: false, astc: false } });
  binder.requestFamily('adult-female');
  for (let i = 0; i < 120; i++) { mgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
  assert.equal(binder.promote('adult-female', false), true);
  // Intentional borrowed adult-male fallback accepted cleanly!
  const promoted = binder.active('adult-female');
  assert.ok(promoted && promoted.kind === 'v2' && promoted.family === 'adult-male', 'mismatched female GLB rejected; borrowed adult-male fallback succeeded');
  // Mismatched female LOD0 bust (3,657 verts) was NOT registered; standalone bust (5,262 verts) serves portraits instead.
  const bust = binder.portraitBust('adult-female');
  assert.ok(bust && bust.getAttribute('position').count === 5262, 'mismatched female LOD0 bust rejected before registration');
  binder.dispose();
  mgr.dispose();
});

test('R1 Fix 6: non-finite optional tangent rejected at intake, WGSL upper-bounds inverseSqrt, and in-place normal zeroing invalidates bust cache', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const realMaleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;

  // 6A: +Infinity tangent on external bust rejected by validatePortraitBust, isPortraitBustValid, setPortraitBust, and C3GpuPortrait.
  const infTanBust = realMaleBust.clone();
  const n = infTanBust.getAttribute('position').count;
  const badTan = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) { badTan[i * 4] = 1; badTan[i * 4 + 3] = 1; }
  badTan[0] = Number.POSITIVE_INFINITY;
  infTanBust.setAttribute('tangent', new T.BufferAttribute(badTan, 4));
  assert.ok(validatePortraitBust(infTanBust).length > 0, '+Infinity tangent rejected by validatePortraitBust');
  assert.equal(isPortraitBustValid(infTanBust), false, '+Infinity tangent rejected by isPortraitBustValid');
  assert.equal(binder.setPortraitBust('adult-male', infTanBust), false, '+Infinity tangent rejected by setPortraitBust');

  // Also reject zero-handedness (w=0) and zero-length tangent.
  badTan[0] = 1; badTan[3] = 0;
  assert.equal(isPortraitBustValid(infTanBust), false, 'w=0 tangent handedness rejected');
  badTan[0] = 0; badTan[3] = 1;
  assert.equal(isPortraitBustValid(infTanBust), false, 'zero-length tangent rejected');
  infTanBust.dispose();

  // 6B: Verify WGSL bounds squared length ABOVE (< 1.0e30) as well as below before inverseSqrt.
  const sb = createShaderBuilder();
  const femaleAsset = binder.active('adult-female')!;
  const heroGeo = femaleAsset.geometry.clone() as unknown as T.BufferGeometry;
  heroGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
  heroGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  const stillMat = createChimpStill(rows, stub.light, look, binder.v2Bindings('adult-female'));
  const wgslOut = sb.build(heroMesh, new T.Scene(), new T.PerspectiveCamera(), stillMat);
  assert.ok(wgslOut.vertex.includes('len2 < 1.0e30') || wgslOut.fragment.includes('len2 < 1.0e30'), 'WGSL chimpSafeNorm upper-bounds len2 before inverseSqrt');
  assert.ok(wgslOut.fragment.includes('tanLen2 < 1.0e30'), 'WGSL detTan upper-bounds tanLen2 before inverseSqrt');
  assert.ok(wgslOut.fragment.includes('h2 < 1.0e30'), 'WGSL BRDF half-vector upper-bounds h2 before inverseSqrt');
  stillMat.dispose();
  heroGeo.dispose();

  // 6C: Same-object in-place mutation invalidates validation & packing caches (both WITH and WITHOUT needsUpdate = true).
  const mutableBust = realMaleBust.clone();
  const scene = new T.Scene();
  const lod0 = buildChimpGeometry(0.015).geometry;
  const hGeo = lod0.clone() as unknown as T.BufferGeometry;
  hGeo.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([0]), 1));
  hGeo.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
  const hMesh = new T.InstancedMesh(hGeo, new T.NodeMaterial(), 1);
  hMesh.name = 'chimp-portrait';
  hMesh.layers.set(PORTRAIT_LAYER);
  scene.add(hMesh);
  const ledger = createGpuLedger(LEDGER_CAP.high);
  let rt: T.RenderTarget | null = null;
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;
  const wired = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => mutableBust,
    v2Bindings: () => binder.v2Bindings('adult-male'),
  });
  const { canvas } = makeStubPortraitCanvas();
  const take = async (id: number, now: number) => {
    wired.portrait.request(id, canvas);
    wired.portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // First draw succeeds with valid bust.
  await take(1, 1000);
  assert.equal(wired.portrait.usingBust, true);
  assert.equal(wired.host.bustLedgerBytes(), portraitBustBytes(mutableBust));

  // Mutate normal[0] to zero IN PLACE WITHOUT setting needsUpdate = true -> must immediately invalidate & fall back!
  const nAttr = mutableBust.getAttribute('normal') as T.BufferAttribute;
  const nArr = nAttr.array as Float32Array;
  const savedX = nArr[0], savedY = nArr[1], savedZ = nArr[2];
  nArr[0] = 0; nArr[1] = 0; nArr[2] = 0;
  await take(2, 1500);
  assert.equal(wired.portrait.usingBust, false, 'in-place normal zeroing (even without needsUpdate) invalidates bust');
  assert.equal(wired.host.bustLedgerBytes(), 0, 'invalidated bust retired to 0 B');

  // Restore valid normal and bump version (needsUpdate = true) -> bust accepted again; then zero + needsUpdate -> bindBust rejects!
  nArr[0] = savedX; nArr[1] = savedY; nArr[2] = savedZ;
  nAttr.needsUpdate = true;
  await take(3, 2000);
  assert.equal(wired.portrait.usingBust, true, 'restored bust re-accepted after version bump');
  nArr[0] = 0; nArr[1] = 0; nArr[2] = 0;
  nAttr.needsUpdate = true;
  const bustMesh = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  assert.equal(wired.host.bindBust(bustMesh, mutableBust), false, 'version-bumped zero normal rejected directly by host.bindBust');

  wired.dispose();
  mutableBust.dispose();
  hGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

// ---------------------------------------------------------------------------------------------------------------
// R2 Fix 3.1 / 3.2 / 3.3 regressions: real Three r186 RenderObjects / Geometries / Attributes / WebGPUAttributeUtils
// + gpu-tap shared-buffer lifetime, zero-pending completion hook, and per-ledger shared dispatcher across replaced hosts.

interface MockGpuBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly data: ArrayBuffer;
  destroyed: boolean;
  destroyCount: number;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

interface RealThreeHarness {
  readonly device: GPUDevice;
  readonly backend: {
    readonly isWebGPUBackend: true;
    readonly device: GPUDevice;
    get(obj: object): { buffer?: MockGpuBuffer; _itemSize?: number; _paddedItemSize?: number };
    delete(obj: object): void;
    createAttribute(attr: object): void;
    createIndexAttribute(attr: object): void;
    updateAttribute(attr: object): void;
    destroyAttribute(attr: object): void;
  };
  readonly buffers: MockGpuBuffer[];
  readonly info: { memory: { geometries: number }; render: { calls: number } };
  bufferOf(attr: object): MockGpuBuffer | undefined;
  isResident(attr: object): boolean;
  drawMesh(mesh: T.Mesh, scene: T.Scene, camera: T.Camera): void;
  createTargetBacking(target: T.RenderTarget): MockGpuBuffer;
  dispose(): void;
}

const THREE_NODE_ATTR_NAMES = [
  'position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC', 'uv', 'aPart', 'tangent', 'aSlot', 'aLodFade',
] as const;

async function createRealThreeWebGpuHarness(ledger: GpuLedger): Promise<RealThreeHarness> {
  const req = createRequire(import.meta.url);
  const threeDir = path.resolve(path.dirname(req.resolve('three')), '..');
  const loadThree = (rel: string): Promise<{ default: new (...args: unknown[]) => unknown }> =>
    import(pathToFileURL(path.join(threeDir, rel)).href) as Promise<{ default: new (...args: unknown[]) => unknown }>;

  const [
    { default: RenderObjectsCtor },
    { default: GeometriesCtor },
    { default: AttributesCtor },
    { default: InfoCtor },
    { default: DataMapCtor },
    { default: WebGPUAttributeUtilsCtor },
  ] = await Promise.all([
    loadThree('src/renderers/common/RenderObjects.js'),
    loadThree('src/renderers/common/Geometries.js'),
    loadThree('src/renderers/common/Attributes.js'),
    loadThree('src/renderers/common/Info.js'),
    loadThree('src/renderers/common/DataMap.js'),
    loadThree('src/renderers/webgpu/utils/WebGPUAttributeUtils.js'),
  ]);

  const g = globalThis as unknown as { GPUBufferUsage?: Record<string, number> };
  const hadUsage = g.GPUBufferUsage !== undefined;
  const prevUsage = g.GPUBufferUsage;
  if (!g.GPUBufferUsage) {
    g.GPUBufferUsage = { MAP_READ: 0x01, MAP_WRITE: 0x02, COPY_SRC: 0x04, COPY_DST: 0x08, INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80 };
  }

  const buffers: MockGpuBuffer[] = [];
  const device = {
    createBuffer(desc: GPUBufferDescriptor): MockGpuBuffer {
      const buf: MockGpuBuffer = {
        label: desc.label ?? '',
        size: desc.size,
        usage: desc.usage,
        data: new ArrayBuffer(desc.size),
        destroyed: false,
        destroyCount: 0,
        getMappedRange() { return this.data; },
        unmap() {},
        destroy() { this.destroyed = true; this.destroyCount++; },
      };
      buffers.push(buf);
      return buf;
    },
    createTexture(desc: GPUTextureDescriptor) {
      return { label: desc.label ?? '', destroy() {} };
    },
    queue: { writeBuffer() {} },
  } as unknown as GPUDevice;

  const backendData = new DataMapCtor() as {
    get(obj: object): { buffer?: MockGpuBuffer; _itemSize?: number; _paddedItemSize?: number };
    delete(obj: object): void;
  };
  let attrUtils: {
    createAttribute(attr: object, usage: number): void;
    updateAttribute(attr: object): void;
    destroyAttribute(attr: object): void;
  };
  const backend = {
    isWebGPUBackend: true as const,
    device,
    get(obj: object) { return backendData.get(obj); },
    delete(obj: object) { backendData.delete(obj); },
    createAttribute(attr: object) { attrUtils.createAttribute(attr, g.GPUBufferUsage!.VERTEX | g.GPUBufferUsage!.COPY_DST); },
    createIndexAttribute(attr: object) { attrUtils.createAttribute(attr, g.GPUBufferUsage!.INDEX | g.GPUBufferUsage!.COPY_DST); },
    updateAttribute(attr: object) { attrUtils.updateAttribute(attr); },
    destroyAttribute(attr: object) { attrUtils.destroyAttribute(attr); },
  };
  attrUtils = new WebGPUAttributeUtilsCtor(backend) as typeof attrUtils;

  const tap = tapDevice(device, ledger, backend);
  const info = new InfoCtor() as { memory: { geometries: number }; render: { calls: number }; createAttribute(): void; destroyAttribute(): void };
  const attributes = new AttributesCtor(backend, info) as {
    has(attr: object): boolean;
    get(attr: object): Record<string, unknown>;
    delete(attr: object): unknown;
  };
  const geometries = new GeometriesCtor(attributes, info) as {
    updateForRender(ro: unknown): void;
  };
  const nodes = {
    getCacheKey: () => 1,
    getForRender(ro: { object: T.Mesh }) {
      const nodeAttributes: ({ name: string } | { node: { attribute: T.BufferAttribute } })[] = THREE_NODE_ATTR_NAMES.map(name => ({ name }));
      if ((ro.object as T.InstancedMesh).isInstancedMesh) {
        nodeAttributes.push({ node: { attribute: (ro.object as T.InstancedMesh).instanceMatrix } });
      }
      return { nodeAttributes, hardwareClipping: false, observer: {}, createBindings: () => [] };
    },
    delete() {},
  };
  const pipelines = { delete() {} };
  const bindings = { deleteForRender() {} };
  const fakeRenderer = { backend, contextNode: { id: 1, version: 0 }, _currentSourceMaterial: null };
  const renderObjects = new RenderObjectsCtor(fakeRenderer, nodes, geometries, pipelines, bindings, info) as {
    get(object: T.Mesh, material: T.Material, scene: T.Scene, camera: T.Camera, lightsNode: object, renderContext: object, clippingContext: null): unknown;
    dispose(): void;
  };
  const lightsNode = {};
  const renderContext = { id: 1 };

  const holderOf = (attr: object): object => {
    const interleaved = attr as { isInterleavedBufferAttribute?: boolean; data?: object };
    return interleaved.isInterleavedBufferAttribute && interleaved.data ? interleaved.data : attr;
  };

  return {
    device,
    backend,
    buffers,
    info,
    bufferOf(attr: object): MockGpuBuffer | undefined {
      return backend.get(holderOf(attr)).buffer;
    },
    isResident(attr: object): boolean {
      const buf = backend.get(holderOf(attr)).buffer;
      return !!buf && !buf.destroyed && attributes.has(attr);
    },
    drawMesh(mesh: T.Mesh, scene: T.Scene, camera: T.Camera): void {
      info.render.calls++;
      const ro = renderObjects.get(mesh, mesh.material as T.Material, scene, camera, lightsNode, renderContext, null);
      geometries.updateForRender(ro);
    },
    createTargetBacking(target: T.RenderTarget): MockGpuBuffer {
      const buf = device.createBuffer({
        label: 'portrait-target',
        size: PORTRAIT_BYTES,
        usage: g.GPUBufferUsage!.COPY_DST,
      }) as unknown as MockGpuBuffer;
      target.addEventListener('dispose', () => { buf.destroy(); });
      return buf;
    },
    dispose(): void {
      renderObjects.dispose();
      tap.dispose();
      if (!hadUsage) delete g.GPUBufferUsage;
      else g.GPUBufferUsage = prevUsage;
    },
  };
}

test('R2 Fix 3.1: real Three RenderObjects/Geometries/Attributes/WebGPUAttributeUtils + gpu-tap preserve shared & borrowed buffers across material swaps and teardown', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  const scene = new T.Scene();
  const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
  const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
  const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
  heroGeo.setAttribute('aSlot', heroSlot);
  heroGeo.setAttribute('aLodFade', heroFade);
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  scene.add(heroMesh);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const three = await createRealThreeWebGpuHarness(ledger);

  // Draw hero once so hero's aSlot & aLodFade live in real Three Attributes + gpu-tap under 'hero'.
  ledger.own('hero', 'char', heroSlot, heroFade, heroMesh.instanceMatrix, heroGeo.getAttribute('position'), heroGeo.getIndex());
  three.drawMesh(heroMesh, scene, new T.PerspectiveCamera());
  const heroSlotBuf = three.bufferOf(heroSlot)!;
  const heroFadeBuf = three.bufferOf(heroFade)!;
  assert.ok(heroSlotBuf && !heroSlotBuf.destroyed, 'hero aSlot GPU buffer resident');
  assert.ok(heroFadeBuf && !heroFadeBuf.destroyed, 'hero aLodFade GPU buffer resident');
  const heroLiveBytes = ledger.live();
  assert.ok(heroLiveBytes > 0);

  let rt: T.RenderTarget | null = null;
  const backedTargets = new WeakSet<T.RenderTarget>();
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      if ((obj as T.Mesh).isMesh) three.drawMesh(obj as T.Mesh, scn, cam);
    },
    render(scn: T.Scene, cam: T.Camera) {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      for (const child of scn.children) {
        if ((child as T.Mesh).isMesh && child.visible && child.layers.test(cam.layers)) {
          three.drawMesh(child as T.Mesh, scn, cam);
        }
      }
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  // Build a second female geometry sharing exact uv, aPart, and index with femaleBust, with fresh position/normal
  // so packBody allocates a brand-new 265,408 B packed body buffer (Astra's exact failing replacement shape!).
  const femaleBust2 = new T.BufferGeometry();
  for (const [name, attr] of Object.entries(femaleBust.attributes)) {
    const ba = attr as T.BufferAttribute;
    if (name === 'uv' || name === 'aPart') femaleBust2.setAttribute(name, ba);
    else femaleBust2.setAttribute(name, ba.clone());
  }
  femaleBust2.setIndex(femaleBust.getIndex());

  const baseFemV2 = binder.v2Bindings('adult-female')!;
  let currentBust: T.BufferGeometry = maleBust;
  let currentV2 = { ...baseFemV2, diffusion: null as typeof baseFemV2.diffusion };

  const wired = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => currentBust,
    v2Bindings: () => currentV2,
  });
  const { canvas } = makeStubPortraitCanvas();
  const take = async (id: number, now: number) => {
    wired.portrait.request(id, canvas);
    wired.portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // 1. Draw male (submit 1).
  await take(1, 1000);
  assert.equal(wired.portrait.usingBust, true);
  const maleMesh = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const malePackedBuf = three.bufferOf(maleMesh.geometry.getAttribute('position'))!;
  assert.ok(malePackedBuf && !malePackedBuf.destroyed);
  ledger.submit(1);

  // 2. Draw female (submit 2) -> male must stay live before retire(1).
  currentBust = femaleBust;
  await take(2, 1400);
  assert.equal(wired.portrait.usingBust, true);
  const femMesh1 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  assert.notEqual(femMesh1, maleMesh, 'distinct InstancedMesh per wrapper lifetime');
  const fem1PackedBuf = three.bufferOf(femMesh1.geometry.getAttribute('position'))!;
  const sharedUv = femaleBust.getAttribute('uv');
  const sharedPart = femaleBust.getAttribute('aPart');
  const sharedIdx = femaleBust.getIndex()!;
  const sharedUvBuf = three.bufferOf(sharedUv)!;
  const sharedPartBuf = three.bufferOf(sharedPart)!;
  const sharedIdxBuf = three.bufferOf(sharedIdx)!;
  assert.equal(malePackedBuf.destroyed, false, 'male buffer stays live before retire(1)');
  ledger.submit(2);

  // 3. retire(1) -> male buffers destroyed cleanly, female + hero buffers untouched.
  ledger.retire(1);
  assert.equal(malePackedBuf.destroyed, true, 'male packed buffer destroyed on retire(1)');
  assert.equal(fem1PackedBuf.destroyed, false);
  assert.equal(three.isResident(heroSlot), true);
  assert.equal(three.isResident(heroFade), true);

  // 4. Draw female again (submit 3).
  await take(2, 1800);
  ledger.submit(3);

  // 5. Draw femaleBust2 (fresh packed body, sharing uv/aPart/index/aSlot/aLodFade) + material key swap (diffusion ready!), submit 4 withheld!
  currentBust = femaleBust2;
  currentV2 = { ...baseFemV2, diffusion: baseFemV2.diffusion };
  await take(3, 2200);
  assert.equal(wired.portrait.usingBust, true);
  const femMesh2 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  assert.notEqual(femMesh2, femMesh1, 'distinct InstancedMesh on wrapper swap');
  const fem2PackedBuf = three.bufferOf(femMesh2.geometry.getAttribute('position'))!;
  assert.notEqual(fem2PackedBuf, fem1PackedBuf, 'femaleBust2 has fresh packed body buffer');
  assert.equal(fem1PackedBuf.destroyed, false, 'fem1 packed buffer stays live before retire(3)');
  ledger.submit(4); // withhold retire(4)!

  // 6. retire(3): old female wrapper disposes BEFORE superseded material -> fem1 unique packed body destroyed,
  //    ALL FIVE shared buffers (uv, aPart, index, aSlot, aLodFade) + fem2 packed body stay 100% resident!
  ledger.retire(3);
  assert.equal(wired.portrait.usingBust, true);
  assert.equal(fem1PackedBuf.destroyed, true, 'superseded fem1 unique packed body destroyed on retire(3)');
  assert.equal(fem2PackedBuf.destroyed, false, 'active fem2 packed body stays resident across retire(3)');
  assert.equal(sharedUvBuf.destroyed, false, 'shared uv buffer stays resident across retire(3)');
  assert.equal(sharedPartBuf.destroyed, false, 'shared aPart buffer stays resident across retire(3)');
  assert.equal(sharedIdxBuf.destroyed, false, 'shared index buffer stays resident across retire(3)');
  assert.equal(heroSlotBuf.destroyed, false, 'borrowed hero aSlot buffer stays resident across retire(3)');
  assert.equal(heroFadeBuf.destroyed, false, 'borrowed hero aLodFade buffer stays resident across retire(3)');
  assert.equal(three.isResident(sharedUv), true);
  assert.equal(three.isResident(sharedPart), true);
  assert.equal(three.isResident(sharedIdx), true);
  assert.equal(three.isResident(heroSlot), true);
  assert.equal(three.isResident(heroFade), true);

  // 7. Same bust object (femaleBust2) + tierMix reference swap -> rotates to distinct (wrapper, mesh), submit 5 withheld!
  currentV2 = { ...currentV2, tierMix: { value: 1 } };
  await take(3, 2600);
  assert.equal(wired.portrait.usingBust, true);
  const femMesh3 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  assert.notEqual(femMesh3, femMesh2, 'same-bust material swap rotates to a distinct InstancedMesh');
  ledger.submit(5); // withhold retire(5)!

  // retire(4) -> ALL SIX shared buffers (fem2PackedBuf, uv, aPart, index, aSlot, aLodFade) stay resident!
  ledger.retire(4);
  assert.equal(fem2PackedBuf.destroyed, false, 'shared packed body stays resident across same-bust material swap');
  assert.equal(sharedUvBuf.destroyed, false);
  assert.equal(sharedPartBuf.destroyed, false);
  assert.equal(sharedIdxBuf.destroyed, false);
  assert.equal(heroSlotBuf.destroyed, false);
  assert.equal(heroFadeBuf.destroyed, false);

  // 8. Dispose portrait + host while submit(5) is withheld -> ZERO active buffers destroyed yet!
  wired.dispose();
  assert.equal(fem2PackedBuf.destroyed, false, 'active bust buffers wait for retire(5)');
  assert.equal(sharedUvBuf.destroyed, false);

  // 9. retire(5) -> bust's own buffers & target destroyed cleanly, while hero's aSlot & aLodFade STAY ALIVE AND RESIDENT!
  ledger.retire(5);
  assert.equal(fem2PackedBuf.destroyed, true, 'bust packed body destroyed after retire(5)');
  assert.equal(sharedUvBuf.destroyed, true, 'bust uv destroyed after retire(5)');
  assert.equal(sharedPartBuf.destroyed, true, 'bust aPart destroyed after retire(5)');
  assert.equal(sharedIdxBuf.destroyed, true, 'bust index destroyed after retire(5)');
  assert.equal(heroSlotBuf.destroyed, false, 'hero aSlot stays ALIVE after portrait teardown');
  assert.equal(heroFadeBuf.destroyed, false, 'hero aLodFade stays ALIVE after portrait teardown');
  assert.equal(three.isResident(heroSlot), true, 'hero aSlot remains resident in Three Attributes after portrait teardown');
  assert.equal(three.isResident(heroFade), true, 'hero aLodFade remains resident in Three Attributes after portrait teardown');
  assert.equal(wired.host.pendingDisposals(), 0);
  assert.equal(ledger.live(), heroLiveBytes, '0 B portrait/bust GPU bytes leaked after retire(5)');

  three.dispose();
  femaleBust2.dispose();
  heroGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R2 Fix 3.2: requestCompletion hook drains all retired callbacks when ledger.pending() === 0 (including post-teardown)', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const draws: readonly [ChimpFamily, T.BufferGeometry][] = [
    ['adult-male', binder.portraitBust('adult-male') as unknown as T.BufferGeometry],
    ['adult-female', binder.portraitBust('adult-female') as unknown as T.BufferGeometry],
    ['juvenile', binder.portraitBust('juvenile') as unknown as T.BufferGeometry],
    ['infant', binder.portraitBust('infant') as unknown as T.BufferGeometry],
    ['adult-male', binder.standalonePortraitBust() as unknown as T.BufferGeometry],
  ];
  const lod0 = buildChimpGeometry(0.015).geometry;

  const scene = new T.Scene();
  const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
  const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
  const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
  heroGeo.setAttribute('aSlot', heroSlot);
  heroGeo.setAttribute('aLodFade', heroFade);
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  scene.add(heroMesh);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const three = await createRealThreeWebGpuHarness(ledger);
  ledger.own('hero', 'char', heroSlot, heroFade, heroMesh.instanceMatrix, heroGeo.getAttribute('position'), heroGeo.getIndex());
  three.drawMesh(heroMesh, scene, new T.PerspectiveCamera());
  const heroLiveBytes = ledger.live();

  let rt: T.RenderTarget | null = null;
  const backedTargets = new WeakSet<T.RenderTarget>();
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      if ((obj as T.Mesh).isMesh) three.drawMesh(obj as T.Mesh, scn, cam);
    },
    render(scn: T.Scene, cam: T.Camera) {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      for (const child of scn.children) {
        if ((child as T.Mesh).isMesh && child.visible && child.layers.test(cam.layers)) {
          three.drawMesh(child as T.Mesh, scn, cam);
        }
      }
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  // Single-flight scene-webgpu.ts-style completion scheduler driven EXCLUSIVELY by requestCompletion (no polling, no unrelated frees).
  let fenceInFlight = false;
  const completionQueue: { serial: number; fire: () => void }[] = [];
  const requestedSerials: number[] = [];
  const requestCompletion = (serial: number): void => {
    requestedSerials.push(serial);
    if (fenceInFlight) return;
    fenceInFlight = true;
    completionQueue.push({
      serial,
      fire: () => {
        fenceInFlight = false;
        ledger.retire(serial);
      },
    });
  };

  let currentFam: ChimpFamily = 'adult-male';
  let currentBust: T.BufferGeometry = draws[0][1];
  const wired = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => currentBust,
    v2Bindings: () => binder.v2Bindings(currentFam),
    requestCompletion,
  });
  const { canvas } = makeStubPortraitCanvas();
  const take = async (id: number, now: number) => {
    wired.portrait.request(id, canvas);
    wired.portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  let t = 1000;
  for (let i = 0; i < draws.length; i++) {
    currentFam = draws[i][0];
    currentBust = draws[i][1];
    await take(i + 1, t);
    ledger.submit(i + 1);
    t += 400;
  }
  wired.portrait.dispose();
  wired.portrait.dispose();
  wired.host.dispose();
  wired.host.dispose();

  // Exact zero-pending stall precondition: ledger.pending() === 0 while 7+ callbacks & >3 MB of tapped buffers await retirement!
  assert.equal(ledger.pending(), 0, 'ledger.pending() is 0 because tapped resources are live until destroyed');
  assert.ok(wired.host.pendingDisposals() >= 7, '5 wrappers + target + material queued');
  assert.ok(ledger.live() > heroLiveBytes + 3_000_000, '>3 MB live portrait + bust buffers waiting for completion');
  assert.ok(completionQueue.length === 1, 'single-flight completion scheduled automatically by requestCompletion');

  // Drain ONLY via the requestCompletion hook (rearming automatically for newer serials until empty).
  let steps = 0;
  while (completionQueue.length > 0) {
    assert.ok(++steps <= 16, 'drains in bounded completion steps without infinite loop');
    completionQueue.shift()!.fire();
  }

  assert.equal(wired.host.pendingDisposals(), 0, 'all queued callbacks drained via requestCompletion alone');
  assert.equal(ledger.pending(), 0);
  assert.equal(ledger.live(), heroLiveBytes, 'exact 0 B portrait/bust live leak after requestCompletion drain');
  assert.ok(requestedSerials.includes(5), 'rearmed up through final serial 5');

  // Post-teardown queuing: even after host.dispose(), deferDispose still triggers requestCompletion!
  const postRequested: number[] = [];
  let postDrained = 0;
  const host2 = createC3PortraitHost({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    requestCompletion: serial => postRequested.push(serial),
  });
  ledger.submit(6);
  host2.dispose();
  host2.deferDispose(() => { postDrained++; });
  assert.deepEqual(postRequested, [6], 'requestCompletion stays active after host.dispose()');
  assert.equal(postDrained, 0);
  ledger.retire(6);
  assert.equal(postDrained, 1, 'post-teardown callback drained cleanly on retire(6)');
  assert.equal(host2.pendingDisposals(), 0);

  three.dispose();
  heroGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R2 Fix 3.3: per-ledger shared completion dispatcher preserves replacement host hooks until last subscriber drains', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  const scene = new T.Scene();
  const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
  const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
  const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
  heroGeo.setAttribute('aSlot', heroSlot);
  heroGeo.setAttribute('aLodFade', heroFade);
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  scene.add(heroMesh);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const origSubmit = ledger.submit;
  const origRetire = ledger.retire;
  const three = await createRealThreeWebGpuHarness(ledger);
  ledger.own('hero', 'char', heroSlot, heroFade, heroMesh.instanceMatrix, heroGeo.getAttribute('position'), heroGeo.getIndex());
  three.drawMesh(heroMesh, scene, new T.PerspectiveCamera());
  const heroLiveBytes = ledger.live();

  let rt: T.RenderTarget | null = null;
  const backedTargets = new WeakSet<T.RenderTarget>();
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      if ((obj as T.Mesh).isMesh) three.drawMesh(obj as T.Mesh, scn, cam);
    },
    render(scn: T.Scene, cam: T.Camera) {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      for (const child of scn.children) {
        if ((child as T.Mesh).isMesh && child.visible && child.layers.test(cam.layers)) {
          three.drawMesh(child as T.Mesh, scn, cam);
        }
      }
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  const { canvas } = makeStubPortraitCanvas();
  const take = async (p: ReturnType<typeof createC3GpuPortrait>['portrait'], id: number, now: number) => {
    p.request(id, canvas);
    p.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    p.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // Exact replacement sequence from R2 audit:
  // Host A draws male -> submit(1) -> A.dispose() twice -> Host B created on SAME ledger -> draws female -> submit(2)
  // -> retire(1) -> B.dispose() twice -> retire(2).
  const reqA: number[] = [];
  let wrapADisposed = 0, matADisposed = 0, targetADisposed = 0;
  const wiredA = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => maleBust,
    v2Bindings: () => binder.v2Bindings('adult-male'),
    requestCompletion: serial => reqA.push(serial),
  });
  await take(wiredA.portrait, 1, 1000);
  const meshA = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const wrapA = meshA.geometry;
  const packedBufA = three.bufferOf(wrapA.getAttribute('position'))!;
  wrapA.addEventListener('dispose', () => { wrapADisposed++; });
  wiredA.host.bustMaterial!.addEventListener('dispose', () => { matADisposed++; });
  wiredA.portrait.target!.addEventListener('dispose', () => { targetADisposed++; });
  ledger.submit(1);

  // Double dispose Host A before Host B is created!
  wiredA.portrait.dispose();
  wiredA.portrait.dispose();
  wiredA.host.dispose();
  wiredA.host.dispose();
  assert.deepEqual(reqA, [1], 'Host A requested completion for serial 1');
  assert.equal(wrapADisposed, 0);
  assert.equal(matADisposed, 0);
  assert.equal(targetADisposed, 0);
  assert.equal(packedBufA.destroyed, false);

  // Create Host B on the SAME ledger while Host A is still awaiting retire(1).
  const reqB: number[] = [];
  let wrapBDisposed = 0, matBDisposed = 0, targetBDisposed = 0;
  const wiredB = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => femaleBust,
    v2Bindings: () => binder.v2Bindings('adult-female'),
    requestCompletion: serial => reqB.push(serial),
  });
  await take(wiredB.portrait, 2, 1500);
  const meshB = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const wrapB = meshB.geometry;
  const packedBufB = three.bufferOf(wrapB.getAttribute('position'))!;
  wrapB.addEventListener('dispose', () => { wrapBDisposed++; });
  wiredB.host.bustMaterial!.addEventListener('dispose', () => { matBDisposed++; });
  wiredB.portrait.target!.addEventListener('dispose', () => { targetBDisposed++; });
  ledger.submit(2);

  // retire(1): Host A finishes draining, MUST NOT unwrap ledger hooks because Host B is still subscribed!
  ledger.retire(1);
  assert.equal(wiredA.host.pendingDisposals(), 0, 'Host A drained cleanly on retire(1)');
  assert.equal(wrapADisposed, 1, 'Host A wrapper disposed once');
  assert.equal(matADisposed, 1, 'Host A material disposed once');
  assert.equal(targetADisposed, 1, 'Host A target disposed once');
  assert.equal(packedBufA.destroyed, true, 'Host A GPU buffer destroyed on retire(1)');
  assert.notEqual(ledger.submit, origSubmit, 'shared dispatcher stays installed while Host B is active');
  assert.notEqual(ledger.retire, origRetire, 'shared dispatcher stays installed while Host B is active');
  assert.equal(wrapBDisposed, 0);
  assert.equal(packedBufB.destroyed, false);

  // Double dispose Host B -> queues for serial 2 and requests completion for 2!
  wiredB.portrait.dispose();
  wiredB.portrait.dispose();
  wiredB.host.dispose();
  wiredB.host.dispose();
  assert.deepEqual(reqB, [2], 'Host B requested completion for serial 2');
  assert.ok(wiredB.host.pendingDisposals() > 0);
  assert.equal(wrapBDisposed, 0);
  assert.equal(packedBufB.destroyed, false);

  // retire(2): Host B drains cleanly (0 stranded callbacks, 0 B live/pending) AND original ledger methods are restored!
  ledger.retire(2);
  assert.equal(wiredB.host.pendingDisposals(), 0, '0 stranded callbacks on Host B after retire(2)');
  assert.equal(wrapBDisposed, 1, 'Host B wrapper disposed once');
  assert.equal(matBDisposed, 1, 'Host B material disposed once');
  assert.equal(targetBDisposed, 1, 'Host B target disposed once');
  assert.equal(packedBufB.destroyed, true, 'Host B GPU buffer destroyed on retire(2)');
  assert.equal(ledger.pending(), 0);
  assert.equal(ledger.live(), heroLiveBytes, 'exact 0 B live portrait/bust leak across replaced hosts');
  assert.equal(ledger.submit, origSubmit, 'original ledger.submit restored after last subscriber drained');
  assert.equal(ledger.retire, origRetire, 'original ledger.retire restored after last subscriber drained');

  // Verify a fresh Host C created after full restoration has no stale submittedSerial carryover.
  const hostC = createC3PortraitHost({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
  });
  let cRanImmediately = false;
  hostC.deferDispose(() => { cRanImmediately = true; });
  assert.equal(cRanImmediately, true, 'fresh Host C after restore starts with no stale in-flight serial');
  hostC.dispose();
  assert.equal(ledger.submit, origSubmit);
  assert.equal(ledger.retire, origRetire);

  three.dispose();
  heroGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R3-1: already-retired synchronous material rotation preserves wrapper->mesh->material order and original resident buffers', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  const scene = new T.Scene();
  const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
  const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
  const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
  heroGeo.setAttribute('aSlot', heroSlot);
  heroGeo.setAttribute('aLodFade', heroFade);
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  scene.add(heroMesh);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const three = await createRealThreeWebGpuHarness(ledger);
  ledger.own('hero', 'char', heroSlot, heroFade, heroMesh.instanceMatrix, heroGeo.getAttribute('position'), heroGeo.getIndex());
  three.drawMesh(heroMesh, scene, new T.PerspectiveCamera());
  const heroSlotBuf = three.bufferOf(heroSlot)!;
  const heroFadeBuf = three.bufferOf(heroFade)!;
  const heroLiveBytes = ledger.live();

  let rt: T.RenderTarget | null = null;
  const backedTargets = new WeakSet<T.RenderTarget>();
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      if ((obj as T.Mesh).isMesh) three.drawMesh(obj as T.Mesh, scn, cam);
    },
    render(scn: T.Scene, cam: T.Camera) {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      for (const child of scn.children) {
        if ((child as T.Mesh).isMesh && child.visible && child.layers.test(cam.layers)) {
          three.drawMesh(child as T.Mesh, scn, cam);
        }
      }
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  const femaleBust2 = new T.BufferGeometry();
  for (const [name, attr] of Object.entries(femaleBust.attributes)) {
    const ba = attr as T.BufferAttribute;
    if (name === 'uv' || name === 'aPart') femaleBust2.setAttribute(name, ba);
    else femaleBust2.setAttribute(name, ba.clone());
  }
  femaleBust2.setIndex(femaleBust.getIndex());

  const baseFemV2 = binder.v2Bindings('adult-female')!;
  let currentBust: T.BufferGeometry = maleBust;
  let currentV2 = { ...baseFemV2, diffusion: null as typeof baseFemV2.diffusion };

  const wired = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => currentBust,
    v2Bindings: () => currentV2,
  });
  const { canvas } = makeStubPortraitCanvas();
  const take = async (id: number, now: number) => {
    wired.portrait.request(id, canvas);
    wired.portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // Draws 1..4: male (1) -> female (2) -> retire(1) -> female (3) -> femaleBust2 + diffusion (4) -> retire(3).
  await take(1, 1000);
  ledger.submit(1);
  currentBust = femaleBust;
  await take(2, 1400);
  ledger.submit(2);
  ledger.retire(1);
  await take(2, 1800);
  ledger.submit(3);
  currentBust = femaleBust2;
  currentV2 = { ...baseFemV2, diffusion: baseFemV2.diffusion };
  await take(3, 2200);
  ledger.submit(4);
  ledger.retire(3);

  // Capture draw 4's exact wrapper, mesh, material, and ALL 6 live GPU buffer identities!
  const mesh4 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const wrap4 = mesh4.geometry;
  const mat4 = wired.host.bustMaterial!;
  const packedData4 = (wrap4.getAttribute('position') as T.InterleavedBufferAttribute).data;
  const packedBuf4 = three.bufferOf(wrap4.getAttribute('position'))!;
  const uvAttr = femaleBust2.getAttribute('uv');
  const partAttr = femaleBust2.getAttribute('aPart');
  const idxAttr = femaleBust2.getIndex()!;
  const uvBuf4 = three.bufferOf(uvAttr)!;
  const partBuf4 = three.bufferOf(partAttr)!;
  const idxBuf4 = three.bufferOf(idxAttr)!;

  const syncOrder: string[] = [];
  wrap4.addEventListener('dispose', () => syncOrder.push('wrapper4'));
  mesh4.addEventListener('dispose', () => syncOrder.push('mesh4'));
  mat4.addEventListener('dispose', () => syncOrder.push('material4'));

  // R3-1 key timing: retire(4) IMMEDIATELY AFTER submit(4), BEFORE changing tierMix on the same female bust!
  ledger.retire(4);
  currentV2 = { ...currentV2, tierMix: { value: 1 } };
  await take(3, 2600);
  ledger.submit(5);

  assert.equal(wired.portrait.usingBust, true);
  assert.deepEqual(syncOrder, ['wrapper4', 'mesh4', 'material4'], 'synchronous rotation disposes wrapper -> mesh -> material');

  const mesh5 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  assert.notEqual(mesh5, mesh4);
  const packedData5 = (mesh5.geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
  assert.equal(packedData5, packedData4, 'synchronous rotation shares packed body holder');
  // Original buffer identities, destroyCount === 0, AND ledger.resident === true across synchronous rotation!
  assert.equal(three.bufferOf(mesh5.geometry.getAttribute('position')), packedBuf4, 'original packed body buffer identity preserved');
  assert.equal(packedBuf4.destroyed, false);
  assert.equal(packedBuf4.destroyCount, 0);
  assert.equal(ledger.resident(packedData5), true, 'packed body remains resident in ledger');
  assert.equal(three.bufferOf(uvAttr), uvBuf4, 'original uv buffer identity preserved');
  assert.equal(uvBuf4.destroyCount, 0);
  assert.equal(ledger.resident(uvAttr), true);
  assert.equal(three.bufferOf(partAttr), partBuf4, 'original aPart buffer identity preserved');
  assert.equal(partBuf4.destroyCount, 0);
  assert.equal(ledger.resident(partAttr), true);
  assert.equal(three.bufferOf(idxAttr), idxBuf4, 'original index buffer identity preserved');
  assert.equal(idxBuf4.destroyCount, 0);
  assert.equal(ledger.resident(idxAttr), true);
  assert.equal(three.bufferOf(heroSlot), heroSlotBuf, 'original hero aSlot buffer identity preserved');
  assert.equal(heroSlotBuf.destroyCount, 0);
  assert.equal(ledger.resident(heroSlot), true);
  assert.equal(three.bufferOf(heroFade), heroFadeBuf, 'original hero aLodFade buffer identity preserved');
  assert.equal(heroFadeBuf.destroyCount, 0);
  assert.equal(ledger.resident(heroFade), true);

  wired.portrait.dispose();
  wired.portrait.dispose();
  wired.host.dispose();
  wired.host.dispose();
  ledger.retire(5);
  assert.equal(wired.host.pendingDisposals(), 0);
  assert.equal(ledger.live(), heroLiveBytes);
  assert.equal(heroSlotBuf.destroyCount, 0);
  assert.equal(heroFadeBuf.destroyCount, 0);

  three.dispose();
  femaleBust2.dispose();
  heroGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R3-2: evict cached packed body when its last wrapper retires while preserving overlapping wrappers', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const lod0 = buildChimpGeometry(0.015).geometry;

  const scene = new T.Scene();
  const heroGeo = lod0.clone() as unknown as T.BufferGeometry;
  const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
  const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
  heroGeo.setAttribute('aSlot', heroSlot);
  heroGeo.setAttribute('aLodFade', heroFade);
  const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  scene.add(heroMesh);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const three = await createRealThreeWebGpuHarness(ledger);
  ledger.own('hero', 'char', heroSlot, heroFade, heroMesh.instanceMatrix, heroGeo.getAttribute('position'), heroGeo.getIndex());
  three.drawMesh(heroMesh, scene, new T.PerspectiveCamera());
  const heroLiveBytes = ledger.live();

  let rt: T.RenderTarget | null = null;
  const backedTargets = new WeakSet<T.RenderTarget>();
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      if ((obj as T.Mesh).isMesh) three.drawMesh(obj as T.Mesh, scn, cam);
    },
    render(scn: T.Scene, cam: T.Camera) {
      if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
      for (const child of scn.children) {
        if ((child as T.Mesh).isMesh && child.visible && child.layers.test(cam.layers)) {
          three.drawMesh(child as T.Mesh, scn, cam);
        }
      }
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  let currentBust: T.BufferGeometry = maleBust;
  const wired = createC3GpuPortrait({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
    bust: () => currentBust,
    v2Bindings: () => binder.v2Bindings(currentBust === maleBust ? 'adult-male' : 'adult-female'),
  });
  const { canvas } = makeStubPortraitCanvas();
  const take = async (id: number, now: number) => {
    wired.portrait.request(id, canvas);
    wired.portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    wired.portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // Part A: male (submit 1) -> female (submit 2) -> retire(1) -> same raw male again (submit 3).
  await take(1, 1000);
  const maleMesh1 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const maleData1 = (maleMesh1.geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
  const maleBuf1 = three.bufferOf(maleMesh1.geometry.getAttribute('position'))!;
  assert.equal(ledger.resident(maleData1), true);
  ledger.submit(1);

  currentBust = femaleBust;
  await take(2, 1400);
  ledger.submit(2);

  // retire(1) destroys male1's 264,576 B buffer AND evicts male1's stale InterleavedBuffer from bustPackCache!
  ledger.retire(1);
  assert.equal(maleBuf1.destroyed, true, 'first male packed buffer destroyed on retire(1)');
  assert.equal(ledger.resident(maleData1), false);

  // Return to the exact same raw maleBust object -> MUST allocate a fresh InterleavedBuffer & resident GPU buffer!
  currentBust = maleBust;
  await take(3, 1800);
  const maleMesh2 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const maleData2 = (maleMesh2.geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
  const maleBuf2 = three.bufferOf(maleMesh2.geometry.getAttribute('position'))!;
  assert.equal(wired.portrait.usingBust, true);
  assert.notEqual(maleData2, maleData1, 'evicted stale packed body and created a fresh InterleavedBuffer');
  assert.notEqual(maleBuf2, maleBuf1, 'created a fresh GPU buffer on family revisit');
  assert.equal(maleBuf2.destroyed, false, 'revisited male GPU buffer is live');
  assert.equal(ledger.resident(maleData2), true, 'revisited male InterleavedBuffer is resident in ledger');
  ledger.submit(3);
  ledger.retire(2);

  // Part B: Overlapping male wrappers — male2 (fenced at 3) -> female (4) -> male3 (5, BEFORE retire(3)!):
  // male3 shares male2's live packed body; retire(3) MUST NOT destroy maleBuf2!
  currentBust = femaleBust;
  await take(4, 2200);
  ledger.submit(4);

  currentBust = maleBust;
  await take(5, 2600);
  const maleMesh3 = scene.getObjectByName('chimp-portrait-bust') as T.Mesh;
  const maleData3 = (maleMesh3.geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
  assert.equal(maleData3, maleData2, 'overlapping male wrapper shares still-live packed body holder');
  ledger.submit(5);

  ledger.retire(3);
  assert.equal(maleBuf2.destroyed, false, 'overlapping male wrapper protects packed buffer across retire(3)');
  assert.equal(maleBuf2.destroyCount, 0);
  assert.equal(ledger.resident(maleData3), true);

  ledger.retire(4);
  wired.portrait.dispose();
  wired.portrait.dispose();
  wired.host.dispose();
  wired.host.dispose();
  ledger.retire(5);

  assert.equal(maleBuf2.destroyed, true, 'packed buffer destroyed once last overlapping wrapper retires');
  assert.ok(maleBuf2.destroyCount >= 1);
  assert.equal(wired.host.pendingDisposals(), 0);
  assert.equal(ledger.live(), heroLiveBytes);

  three.dispose();
  heroGeo.dispose();
  lod0.dispose();
  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R3-3: exception-safe mesh rotation on childadded throw and pre-insertion throw leaks 0 B and leaves only hero child', async () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const pixels = makePortraitPixels();
  const source = makePortraitSource();
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const binder = createC3HeroBinder({ assets: env.manager, compression: { bc: true, etc2: false, astc: false } });
  binder.requestAllFamilies();
  await env.pump(140);
  binder.promoteAll(false);
  binder.step(V2_TIER_DISSOLVE_S);

  const maleBust = binder.portraitBust('adult-male') as unknown as T.BufferGeometry;
  const femaleBust = binder.portraitBust('adult-female') as unknown as T.BufferGeometry;
  const baseFemV2 = binder.v2Bindings('adult-female')!;

  async function runInjectionControl(mode: 'childadded-throw' | 'pre-insertion-throw'): Promise<void> {
    const scene = new T.Scene();
    // Minimal hero geometry carrying the exact 8 B borrowed aSlot + aLodFade baseline.
    const heroGeo = new T.BufferGeometry();
    const heroSlot = new T.InstancedBufferAttribute(new Float32Array([0]), 1);
    const heroFade = new T.InstancedBufferAttribute(new Float32Array([1]), 1);
    heroGeo.setAttribute('aSlot', heroSlot);
    heroGeo.setAttribute('aLodFade', heroFade);
    const heroMesh = new T.InstancedMesh(heroGeo, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    scene.add(heroMesh);

    const ledger = createGpuLedger(LEDGER_CAP.high);
    const three = await createRealThreeWebGpuHarness(ledger);
    ledger.own('hero', 'char', heroSlot, heroFade);
    // Upload only hero's 4 B aSlot + 4 B aLodFade (8 B hero baseline) into Three WebGPU backend via tapDevice.
    three.backend.createAttribute(heroSlot);
    three.backend.createAttribute(heroFade);
    assert.equal(ledger.live(), 8, 'exact 8 B hero baseline before portrait draws');

    let rt: T.RenderTarget | null = null;
    const backedTargets = new WeakSet<T.RenderTarget>();
    const renderer = {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async (obj: T.Object3D, cam: T.Camera, scn: T.Scene) => {
        if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
        if ((obj as T.Mesh).isMesh && obj !== heroMesh) three.drawMesh(obj as T.Mesh, scn, cam);
      },
      render(scn: T.Scene, cam: T.Camera) {
        if (rt && !backedTargets.has(rt)) { backedTargets.add(rt); three.createTargetBacking(rt); }
        for (const child of scn.children) {
          if ((child as T.Mesh).isMesh && child !== heroMesh && child.visible && child.layers.test(cam.layers)) {
            three.drawMesh(child as T.Mesh, scn, cam);
          }
        }
      },
      readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;

    const femaleBust2 = new T.BufferGeometry();
    for (const [name, attr] of Object.entries(femaleBust.attributes)) {
      const ba = attr as T.BufferAttribute;
      if (name === 'uv' || name === 'aPart') femaleBust2.setAttribute(name, ba);
      else femaleBust2.setAttribute(name, ba.clone());
    }
    femaleBust2.setIndex(femaleBust.getIndex());

    let currentBust: T.BufferGeometry = maleBust;
    let currentV2 = { ...baseFemV2, diffusion: null as typeof baseFemV2.diffusion };
    let throwOnNextRotationSecondBind = false;
    let bindCallsDuringRotation = 0;

    const wired = createC3GpuPortrait({
      renderer, scene, ledger, rows, light: stub.light, look,
      bindHeroMesh: () => true,
      bust: () => currentBust,
      v2Bindings: () => currentV2,
      allowBustBind: () => {
        if (throwOnNextRotationSecondBind && ++bindCallsDuringRotation === 2) {
          throwOnNextRotationSecondBind = false;
          throw new Error('injected pre-insertion rotation throw');
        }
        return true;
      },
    });
    const { canvas } = makeStubPortraitCanvas();
    const take = async (id: number, now: number) => {
      wired.portrait.request(id, canvas);
      wired.portrait.render(source, now, true);
      await new Promise(r => setTimeout(r, 0));
      wired.portrait.render(source, now + 16, true);
      await new Promise(r => setTimeout(r, 0));
    };

    // Draws 1..4 matching the 5-draw sequence.
    await take(1, 1000);
    ledger.submit(1);
    currentBust = femaleBust;
    await take(2, 1400);
    ledger.submit(2);
    ledger.retire(1);
    await take(2, 1800);
    ledger.submit(3);
    currentBust = femaleBust2;
    currentV2 = { ...baseFemV2, diffusion: baseFemV2.diffusion };
    await take(3, 2200);
    ledger.submit(4);
    ledger.retire(3);

    // Inject throw right before draw 5's tierMix rotation!
    currentV2 = { ...currentV2, tierMix: { value: 1 } };
    if (mode === 'childadded-throw') {
      const onChildAdded = () => {
        scene.removeEventListener('childadded', onChildAdded);
        throw new Error('injected scene childadded throw');
      };
      scene.addEventListener('childadded', onChildAdded);
    } else {
      throwOnNextRotationSecondBind = true;
      bindCallsDuringRotation = 0;
    }

    // Call 1 triggers rotation -> injected throw -> MUST NOT escape, rolls back to hero fallback (compileAsync),
    // releases bust row to 0 B, and leaves ONLY heroMesh in scene!
    wired.portrait.request(3, canvas);
    wired.portrait.render(source, 2600, true);
    assert.equal(wired.portrait.usingBust, false, `${mode}: rolled back cleanly to hero fallback on throw`);
    assert.equal(wired.host.bustLedgerBytes(), 0, `${mode}: bust row released to 0 B before teardown`);
    assert.equal(scene.children.length, 1, `${mode}: no partially added bust mesh left in scene`);
    assert.equal(scene.children[0], heroMesh);
    await new Promise(r => setTimeout(r, 0));

    // Call 2 completes the draw cleanly (one-shot throw cleared -> fresh bust draw or hero draw) and submits 5.
    wired.portrait.render(source, 2616, true);
    await new Promise(r => setTimeout(r, 0));
    ledger.submit(5);

    wired.portrait.dispose();
    wired.portrait.dispose();
    wired.host.dispose();
    wired.host.dispose();
    ledger.retire(5);
    ledger.retire(5);

    assert.equal(scene.children.length, 1, `${mode}: exactly 1 hero child remains after teardown`);
    assert.equal(scene.children[0], heroMesh);
    assert.equal(wired.host.bustLedgerBytes(), 0, `${mode}: 0 B portrait-bust row`);
    assert.equal(wired.host.portraitLedgerBytes(), 0, `${mode}: 0 B portrait target row`);
    assert.equal(wired.host.pendingDisposals(), 0, `${mode}: 0 queued callbacks`);
    assert.equal(ledger.pending(), 0, `${mode}: 0 B pending in ledger`);
    assert.equal(ledger.live(), 8, `${mode}: exact 8 B hero baseline (0 B leaked, including 64 B matrix)`);

    three.dispose();
    femaleBust2.dispose();
    heroGeo.dispose();
  }

  await runInjectionControl('childadded-throw');
  await runInjectionControl('pre-insertion-throw');

  binder.dispose();
  env.manager.dispose();
  owner.dispose();
});

test('R3-4: LedgerDispatcher subscriber snapshot allocates 0 B per submit/retire across 50,000 submits (GP-1)', () => {
  const owner = new Owner();
  const rows = owner.own(new T.DataTexture(new Float32Array(4 * ROW_TEXELS * 4), ROW_TEXELS, 4, T.RGBAFormat, T.FloatType));
  const look = {
    uWet: { value: 0.2 }, uFill: { value: new T.Color(0.2, 0.2, 0.2) },
    uRim: { value: new T.Color(0.3, 0.3, 0.3) }, uExposure: { value: 1 }, uSkyBounce: { value: 0.3 },
  };
  const stub = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const scene = new T.Scene();
  const ledger = createGpuLedger(LEDGER_CAP.high);
  let rt: T.RenderTarget | null = null;
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async () => {}, render() {}, readRenderTargetPixelsAsync: async () => new Uint16Array(0),
  } as unknown as PortraitRenderer;

  const host = createC3PortraitHost({
    renderer, scene, ledger, rows, light: stub.light, look,
    bindHeroMesh: () => true,
  });

  // Warmup submit + retire path with active subscriber.
  let serial = 1;
  for (let i = 0; i < 5_000; i++) {
    ledger.submit(serial);
    ledger.retire(serial);
    serial++;
  }

  const profiler = new v8.GCProfiler();
  gc();
  const beforeNew = newSpace();
  const beforeHeap = process.memoryUsage().heapUsed;
  profiler.start();
  for (let i = 0; i < 50_000; i++) {
    ledger.submit(serial);
    ledger.retire(serial);
    serial++;
  }
  const gcReport = profiler.stop();
  const afterHeap = process.memoryUsage().heapUsed;
  const afterNew = newSpace();

  const heapGrowth = Math.max(0, afterHeap - beforeHeap);
  const newGrowth = beforeNew >= 0 && afterNew >= 0 ? Math.max(0, afterNew - beforeNew) : 0;
  assert.equal(gcReport.statistics.length, 0, `expected 0 GC collections across 50,000 submits, got ${gcReport.statistics.length}`);
  assert.ok(heapGrowth <= 65_536, `expected <= 65,536 B heap growth across 50,000 submits, got ${heapGrowth} B`);
  assert.ok(newGrowth <= 65_536, `expected <= 65,536 B new-space growth across 50,000 submits, got ${newGrowth} B`);

  host.dispose();
  owner.dispose();
});
