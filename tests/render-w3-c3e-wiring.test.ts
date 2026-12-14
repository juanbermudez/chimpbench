// Wave 3 C3-E Node integration & stress suite (ZERO Chrome):
//   1. Real P1 R1 (90640f1d) 9/9 GLBs + 5/5 sRGB detail textures across BC7 KTX2, ASTC-only, and WebP fallback
//   2. createC3PortraitHost + createC3GpuPortrait wired to GpuLedger + real WGSLNodeBuilder (E1 0v/4f & stub 0v/5f)
//   3. Adversarial ledger controls (reserveBust refusal, bindBust rollback, >=6k/invalid fallback, swap/dispose 0 B)
//   4. AU26 0.335 rad parity, safe normalization on degenerate normals/tangents, MIT lookdev & GP-1 zero-alloc stress
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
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
  familyHeroAssetId, familyLod0AssetId, parseHeroFamilyScene, selectChimpFamily, validatePortraitBust,
  type ChimpFamily,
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
  PORTRAIT_BUST_LEDGER_ROW, createC3GpuPortrait, createC3PortraitHost,
} from '../src/render/webgpu/c3-bust-host';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses, createEnvUniforms } from '../src/render/webgpu/env-passes';
import { LEDGER_CAP, createGpuLedger } from '../src/render/webgpu/ledger';
import { createChimpMaterials, createChimpStill } from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import {
  PORTRAIT_BYTES, PORTRAIT_READBACK_BYTES, PORTRAIT_ROW, portraitBustBytes,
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
      assert.equal(parsed.morphs, null, 'standalone portrait-bust carries 0 morphs');
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES);
      assert.deepEqual(validatePortraitBust(parsed.bust), []);
      assert.equal(parsed.bust.getAttribute('tangent'), undefined, 'bust carries no tangent attribute');
      assert.ok(parsed.bust.getAttribute('uv') && parsed.bust.getAttribute('aPart'), 'bust carries uv & aPart');
    } else if (e.id.endsWith('/lod0')) {
      assert.ok(minY > 0.005 && minY < 0.025 && maxY > 1.22 && maxY < 1.26, `${e.id} Y [${minY}, ${maxY}] m`);
      assert.equal(parsed.morphs, null, `${e.id} LOD0 carries 0 morphs (0 female/male bust morph contamination)`);
      assert.ok(parsed.bust && parsed.bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES, `${e.id} <6k bust`);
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
      ['E1', real.light, 4],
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

      // Feed the full female v2 bindings (WITH 3-part morph bank + swelling + hero tangent) into C3PortraitHost:
      // bindBust MUST strip morphs & tangent so bust WGSL emits 0 morph loads and 0 tangent input!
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
      assert.equal(/@location\(\d+\)\s+tangent\b/.test(bustBuild.vertex), false, `${mode}/${bridgeName} bust: 0 tangent input`);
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
    assert.equal(ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW), undefined);
    assert.equal(ledger.pending(), 0, 'zero fenced pending bytes after retire');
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
