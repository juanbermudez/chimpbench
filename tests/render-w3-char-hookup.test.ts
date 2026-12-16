// Wave 3 C3 Creatures Hookup & P1 R4 (6e2d9f10) Node Proof (ZERO Chrome):
//   1. Real P1 R4 4-family GLBs + 5/5 BC7/ASTC/WebP sRGB maps wired through ArtAssetManager -> createCreatures
//   2. Per-family lods[3] promotion, heroFamily(), heroBindings() (5/5 textures + morph bank + AU26 0.335/0.70),
//      and debug.hero.prefer = 'procedural' fallback
//   3. Zero-allocation F0..F6 FACS row updates responding to pose/expression changes + AU26 parity
//   4. portraitBust(id) & portraitFamily(id) across all 4 families (3,657 / 3,657 / 2,557 / 1,992) + standalone (5,262) fallback
//   5. Offline & missing-assets graceful fallback preserving procedural lods[3] and 0 F0..F6 golden parity
//   6. Clean idempotent creatures.dispose() teardown + ref-count release
//   7. 10,000-frame GP-1 probe (--expose-gc) with active C3 4-family hero switching + F0..F6 FACS updates: 0 GC, <= 65,536 B
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  LEGACY_HERO_ID, createArtAssetManager, type AssetIO, type AssetManifest, type Compression,
} from '../src/render/assets';
import { createCreatures, type CreatureFrame, type CreatureLayer } from '../src/render/creatures';
import {
  CHIMP_FAMILIES, PORTRAIT_BUST_MAX_VERTICES, validatePortraitBust, type ChimpFamily,
} from '../src/render/creatures/body-hero';
import { AU26_RIG_SCALE, AU26_SCULPT_MAX, JAW_OPEN_MAX } from '../src/render/creatures/c3-hero-binder';
import { FACS } from '../src/render/creatures/face';
import { FACS_COUNT, ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { IDLE } from '../src/render/creatures/secondary';
import { createWorld } from '../src/simulation';
import type { Chimp, World } from '../src/types';
import { createStage } from './helpers/creature-stage';
import { installDom, stubContainer } from './helpers/dom-stub';

installDom();

const PUBLIC_ROOT = new URL('../public/', import.meta.url);
const readPublic = (rel: string): Buffer => readFileSync(new URL(rel.replace(/^\//, ''), PUBLIC_ROOT));

async function createRealP1AssetEnv(compression: Compression) {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  let discarded = 0;
  const io: AssetIO = {
    now: () => performance.now(),
    async load(url) {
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
          compression.bc ? THREE.RGBA_BPTC_Format : THREE.RGBA_ASTC_4x4_Format,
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
      discarded++;
      if (value && typeof (value as { dispose?: () => void }).dispose === 'function') {
        (value as { dispose: () => void }).dispose();
      }
    },
  };
  const manager = createArtAssetManager(null, {}, compression, null, { io, root: '/' });
  manager.init('/assets/manifest.json');
  const pump = async (steps = 140) => {
    for (let i = 0; i < steps; i++) {
      manager.pump(16);
      await new Promise(r => setTimeout(r, 1));
    }
  };
  return { manager, pump, getDiscarded: () => discarded };
}

interface FourFamilyFixture {
  readonly world: World;
  readonly byFamily: Record<ChimpFamily, Chimp>;
  readonly ids: Record<ChimpFamily, number>;
  readonly camera: THREE.PerspectiveCamera;
  readonly scene: THREE.Scene;
  makeFrame(elapsed: number, heroHint: number | null, selectedId: number | null, dt?: number): CreatureFrame;
}

function createFourFamilyFixture(): FourFamilyFixture {
  const world = createWorld(42);
  // Pick/configure 4 alive chimps at the origin spanning all 4 families: adult-male, adult-female, juvenile, infant.
  const alive = world.chimps.filter(c => c.alive);
  assert.ok(alive.length >= 4, 'seed world has >= 4 alive chimps');
  const picks = alive.slice(0, 4);
  const specs: readonly [ChimpFamily, number, 'male' | 'female', number][] = [
    ['adult-male', 18, 'male', -0.9],
    ['adult-female', 16, 'female', -0.3],
    ['juvenile', 7, 'male', 0.3],
    ['infant', 2, 'female', 0.9],
  ];
  // Keep only the 4 focal chimps in world.chimps for fast deterministic framing & GP-1 probing.
  world.chimps.length = 0;
  const byFamily = {} as Record<ChimpFamily, Chimp>;
  const ids = {} as Record<ChimpFamily, number>;
  for (let i = 0; i < specs.length; i++) {
    const [fam, age, sex, offsetX] = specs[i];
    const c = picks[i];
    c.age = age;
    c.sex = sex;
    c.stage = age < 5 ? 'infant' : age < 9 ? 'juvenile' : 'adult';
    c.alive = true;
    c.position = [offsetX, 0, 0];
    c.heading = 0;
    c.action = 'forage';
    c.targetId = -1;
    c.motherId = -1;
    c.mood = 'calm';
    c.vocal = null;
    c.vocalUntil = 0;
    c.swelling = sex === 'female' ? 0.85 : 0;
    world.chimps.push(c);
    byFamily[fam] = c;
    ids[fam] = c.id;
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 200);
  // Close enough (~1.5 m) that every chimp fills >420 px (HERO_ENTER_PX) at 1440x800.
  camera.position.set(0, 0.75, 1.55);
  camera.lookAt(0, 0.55, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  return {
    world,
    byFamily,
    ids,
    camera,
    scene,
    makeFrame(elapsed: number, heroHint: number | null, selectedId: number | null, dt = 1 / 60): CreatureFrame {
      return {
        dt,
        elapsed,
        selectedId,
        simRate: 1,
        camera,
        playbackRate: 1,
        viewW: 1440,
        viewH: 800,
        daylight: 1,
        rain: 0,
        highlightTroopId: null,
        layers: { labels: false, social: false, perception: false },
        closeView: true,
        quality: 'high',
        heroHint: heroHint ?? -1,
      };
    },
  };
}

type DebugCreatures = CreatureLayer & {
  debug: {
    lodFade: boolean;
    hero: { id: number; prefer: 'asset' | 'procedural'; drawn: 'none' | 'asset' | 'procedural'; asset: string; vertices: number; swaps: number };
  };
};

async function waitForProceduralHero(scene: THREE.Scene, maxMs = 4000): Promise<void> {
  const start = performance.now();
  while (
    !(scene.getObjectByName('chimps-lod0') && scene.getObjectByName('chimps-lod1')
      && (scene.getObjectByName('chimps-lod3') || scene.getObjectByName('chimps-lod3-asset')))
    && performance.now() - start < maxMs
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
}

function findLod3Mesh(scene: THREE.Scene): THREE.InstancedMesh | null {
  const grp = scene.getObjectByName('creatures');
  if (!grp) return null;
  for (const child of grp.children) {
    if ((child as THREE.InstancedMesh).isInstancedMesh && (child.name === 'chimps-lod3-asset' || child.name === 'chimps-lod3')) {
      const m = child as THREE.InstancedMesh;
      if (m.count > 0) return m;
    }
  }
  for (const child of grp.children) {
    if ((child as THREE.InstancedMesh).isInstancedMesh && (child.name === 'chimps-lod3-asset' || child.name === 'chimps-lod3')) {
      return child as THREE.InstancedMesh;
    }
  }
  return null;
}

function readRowFacs(layer: CreatureLayer, slot: number): Float32Array {
  const data = layer.gpu!.rows.image.data as Float32Array;
  const o = (slot * ROW_TEXELS + ROW.F0) * 4;
  return Float32Array.from(data.subarray(o, o + FACS_COUNT));
}

function slotOfHero(scene: THREE.Scene): number {
  const m = findLod3Mesh(scene);
  if (!m || m.count === 0) return -1;
  const aSlot = m.geometry.getAttribute('aSlot') as THREE.InstancedBufferAttribute | undefined;
  return aSlot ? (aSlot.array as Float32Array)[0] : -1;
}

test('W3-CHAR-HOOKUP 1: real P1 R4 4-family promotion into lods[3], 5/5 sRGB maps across BC7/ASTC/WebP, AU26 0.335/0.70, and procedural prefer fallback', async () => {
  for (const [mode, comp] of [
    ['BC7', { bc: true, etc2: false, astc: false }],
    ['ASTC-only', { bc: false, etc2: false, astc: true }],
    ['WebP', { bc: false, etc2: false, astc: false }],
  ] as const) {
    const env = await createRealP1AssetEnv(comp);
    const fx = createFourFamilyFixture();
    const creatures = createCreatures({
      scene: fx.scene,
      world: fx.world,
      container: stubContainer(),
      groundHeight: () => 0,
      treeAnchor: () => false,
      assets: env.manager,
      compression: comp,
    }) as DebugCreatures;
    creatures.debug.lodFade = false;
    assert.ok(creatures.c3Binder, `${mode}: c3Binder created when ctx.assets supplied`);

    // Wait for async procedural LOD1/0/3 timers so procedural fallback & LOD0/3 selection are ready.
    await waitForProceduralHero(fx.scene);

    let elapsed = 0;
    const step = (heroId: number, n = 4) => {
      for (let i = 0; i < n; i++) {
        elapsed += 1 / 60;
        const f = fx.makeFrame(elapsed, heroId, heroId);
        creatures.collectSupports(f);
        creatures.update(f);
      }
    };

    // Select and verify each of the 4 families promotes into lods[3] with its own P1 R4 GLB & v2 bindings.
    for (const fam of CHIMP_FAMILIES) {
      const id = fx.ids[fam];
      // Aim camera directly at this chimp so it clearly exceeds HERO_ENTER_PX even for the smaller infant!
      const chimp = fx.byFamily[fam];
      const dist = fam === 'infant' ? 0.85 : fam === 'juvenile' ? 1.15 : 1.5;
      fx.camera.position.set(chimp.position[0], 0.55, dist);
      fx.camera.lookAt(chimp.position[0], 0.45, 0);
      fx.camera.updateMatrixWorld(true);

      step(id, 2);
      await env.pump(120);
      step(id, 4);

      assert.equal(creatures.heroFamily!(), fam, `${mode}/${fam}: heroFamily() matches active focal hero`);
      const active = creatures.c3Binder!.active(fam);
      assert.ok(active && active.kind === 'v2' && active.family === fam, `${mode}/${fam}: exact v2 family promoted`);

      const lod3 = findLod3Mesh(fx.scene);
      assert.ok(lod3, `${mode}/${fam}: lods[3] mesh present in scene`);
      assert.equal(lod3.geometry, active.geometry, `${mode}/${fam}: lods[3] uses exact C3 family geometry`);
      assert.equal(creatures.debug.hero.drawn, 'asset', `${mode}/${fam}: debug.hero.drawn === 'asset'`);

      const b = creatures.heroBindings!();
      assert.ok(b, `${mode}/${fam}: heroBindings() defined for active C3 hero`);
      assert.ok(b.albedo && b.normal && b.material && b.flow && b.diffusion, `${mode}/${fam}: 5/5 shared detail maps bound`);
      assert.equal(b.albedo.colorSpace, THREE.SRGBColorSpace, `${mode}/${fam}: albedo uses SRGBColorSpace`);
      assert.equal(b.normal.colorSpace, THREE.NoColorSpace, `${mode}/${fam}: normal uses linear NoColorSpace`);
      assert.equal(b.material.colorSpace, THREE.NoColorSpace, `${mode}/${fam}: material uses linear NoColorSpace`);
      assert.equal(b.flow.colorSpace, THREE.NoColorSpace, `${mode}/${fam}: flow uses linear NoColorSpace`);
      assert.equal(b.diffusion.colorSpace, THREE.NoColorSpace, `${mode}/${fam}: diffusion uses linear NoColorSpace`);
      assert.ok(b.morphPos && b.morphNrm && b.morphMeta, `${mode}/${fam}: multi-part morph bank bound`);
      assert.equal(b.hasSwellMorph, fam === 'adult-female', `${mode}/${fam}: swelling morph bank only on adult-female`);
      assert.equal(b.hasTangent, true, `${mode}/${fam}: MikkTSpace tangent present`);
      assert.equal(b.hasPart, true, `${mode}/${fam}: aPart attribute present`);
      assert.equal(b.au26Scale, AU26_RIG_SCALE, `${mode}/${fam}: AU26 scale === 0.335 / 0.70`);
      assert.ok(Math.abs(b.au26Scale * AU26_SCULPT_MAX - JAW_OPEN_MAX) < 1e-6, `${mode}/${fam}: AU26 0.335 rad parity`);
    }

    // Verify debug.hero.prefer = 'procedural' falls back cleanly and switching back restores C3 hero!
    if (mode === 'BC7') {
      const maleId = fx.ids['adult-male'];
      fx.camera.position.set(fx.byFamily['adult-male'].position[0], 0.55, 1.5);
      fx.camera.lookAt(fx.byFamily['adult-male'].position[0], 0.45, 0);
      fx.camera.updateMatrixWorld(true);
      creatures.debug.hero.prefer = 'procedural';
      step(maleId, 4);
      assert.equal(creatures.debug.hero.drawn, 'procedural', 'debug.hero.prefer = procedural switches lods[3] to procedural');
      assert.equal(creatures.heroFamily!(), null, 'heroFamily() returns null while procedural hero is committed');
      assert.equal(creatures.heroBindings!(), undefined, 'heroBindings() returns undefined while procedural hero is preferred');
      const procLod3 = findLod3Mesh(fx.scene);
      assert.ok(procLod3 && procLod3.name === 'chimps-lod3', 'procedural lods[3] active');

      creatures.debug.hero.prefer = 'asset';
      step(maleId, 4);
      assert.equal(creatures.debug.hero.drawn, 'asset', 'restoring prefer = asset returns to C3 v2 hero');
      assert.equal(creatures.heroFamily!(), 'adult-male', 'heroFamily() restored to adult-male');
      assert.ok(creatures.heroBindings!(), 'heroBindings() restored');
    }

    // Verify clean idempotent teardown & ref-count release on ArtAssetManager.
    creatures.dispose();
    creatures.dispose();
    assert.equal(creatures.heroFamily!(), null, `${mode}: heroFamily() null after dispose`);
    assert.equal(creatures.heroBindings!(), undefined, `${mode}: heroBindings() undefined after dispose`);
    assert.equal(creatures.portraitBust!(fx.ids['adult-male']), null, `${mode}: portraitBust() null after dispose`);
    assert.equal(creatures.portraitFamily!(fx.ids['adult-male']), null, `${mode}: portraitFamily() null after dispose`);
    env.manager.dispose();
    assert.ok(env.getDiscarded() > 0, `${mode}: ArtAssetManager released & discarded loaded C3 assets`);
  }
});

test('W3-CHAR-HOOKUP 2 & 3: F0..F6 FACS row updates respond to pose changes with AU26 calibration, and portraitBust/portraitFamily cover all 4 families + standalone fallback', async () => {
  const env = await createRealP1AssetEnv({ bc: true, etc2: false, astc: false });
  const fx = createFourFamilyFixture();
  const creatures = createCreatures({
    scene: fx.scene,
    world: fx.world,
    container: stubContainer(),
    groundHeight: () => 0,
    treeAnchor: () => false,
    assets: env.manager,
    compression: { bc: true, etc2: false, astc: false },
  }) as DebugCreatures;
  creatures.debug.lodFade = false;
  await waitForProceduralHero(fx.scene);

  // Request all 4 families & standalone bust through portraitBust(id) and pump.
  const expectedBustVerts: Record<ChimpFamily, number> = {
    'adult-male': 3863,
    'adult-female': 3864,
    juvenile: 2685,
    infant: 1992,
  };
  for (const fam of CHIMP_FAMILIES) {
    assert.equal(creatures.portraitFamily!(fx.ids[fam]), fam, `portraitFamily(${fam})`);
    creatures.portraitBust!(fx.ids[fam]);
  }
  assert.equal(creatures.portraitFamily!(-1), null, 'invalid id -1 returns null portraitFamily');
  assert.equal(creatures.portraitFamily!(99999), null, 'absent id 99999 returns null portraitFamily');
  assert.equal(creatures.portraitBust!(-1), null, 'invalid id -1 returns null portraitBust');
  assert.equal(creatures.portraitBust!(99999), null, 'absent id 99999 returns null portraitBust');

  await env.pump(160);

  // Verify exact <6,000-vertex bust counts for all 4 families + standalone 5,468 fallback!
  for (const fam of CHIMP_FAMILIES) {
    const bust = creatures.portraitBust!(fx.ids[fam]);
    assert.ok(bust, `${fam}: portraitBust(id) returned geometry`);
    const vCount = bust.getAttribute('position').count;
    assert.equal(vCount, expectedBustVerts[fam], `${fam}: exact P1 R4 bust vertex count ${expectedBustVerts[fam]}`);
    assert.ok(vCount < PORTRAIT_BUST_MAX_VERTICES);
    assert.deepEqual(validatePortraitBust(bust), []);
  }
  // Clear female family bust -> portraitBust(femaleId) falls back to standalone 5,468-vertex bust!
  assert.equal(creatures.c3Binder!.setPortraitBust('adult-female', null), true);
  const fallbackBust = creatures.portraitBust!(fx.ids['adult-female']);
  assert.ok(fallbackBust, 'fallback to standalone bust when family bust cleared');
  assert.equal(fallbackBust.getAttribute('position').count, 5468, 'standalone bust fallback has 5,468 vertices');
  assert.deepEqual(validatePortraitBust(fallbackBust), []);

  // Verify F0..F6 FACS row updates respond to pose changes (quiet sleep vs play/scream vocal).
  const male = fx.byFamily['adult-male'];
  fx.camera.position.set(male.position[0], 0.55, 1.45);
  fx.camera.lookAt(male.position[0], 0.45, 0);
  fx.camera.updateMatrixWorld(true);

  let elapsed = 0;
  const runFrames = (n: number) => {
    for (let i = 0; i < n; i++) {
      elapsed += 1 / 60;
      const f = fx.makeFrame(elapsed, male.id, male.id);
      creatures.collectSupports(f);
      creatures.update(f);
    }
  };

  // Phase 1: calm sleep -> eyes closed / sleep droop & lowerLipRelax elevated, jawDrop ~0.
  male.action = 'rest';
  male.mood = 'calm';
  male.vocal = null;
  male.vocalUntil = 0;
  fx.world.time += 1;
  runFrames(25);
  const maleSlot = slotOfHero(fx.scene);
  assert.ok(maleSlot >= 0, 'focal male has active lods[3] slot');
  const restFacs = readRowFacs(creatures, maleSlot);

  // Phase 2: high-arousal fearful scream / display -> mouth open (jawDrop / lipsPart) & grin (cornerPull) respond cleanly!
  male.action = 'display';
  male.mood = 'fearful';
  male.vocal = 'scream';
  male.vocalUntil = fx.world.time + 5;
  fx.world.time += 1;
  runFrames(35);
  const screamFacs = readRowFacs(creatures, maleSlot);

  let maxDelta = 0;
  for (let i = 0; i < FACS_COUNT; i++) {
    assert.ok(screamFacs[i] >= 0 && screamFacs[i] <= 1, `FACS[${i}] clamped to [0,1]: ${screamFacs[i]}`);
    const d = Math.abs(screamFacs[i] - restFacs[i]);
    if (d > maxDelta) maxDelta = d;
  }
  assert.ok(maxDelta > 0.15, `F0..F6 FACS row responds to pose change (maxDelta=${maxDelta.toFixed(3)})`);
  assert.ok(screamFacs[FACS.jawDrop] > restFacs[FACS.jawDrop] + 0.1, `AU26 jawDrop rose on scream (${restFacs[FACS.jawDrop].toFixed(3)} -> ${screamFacs[FACS.jawDrop].toFixed(3)})`);
  assert.ok(screamFacs[FACS.lipsPart] > 0.1, `lipsPart active on scream (${screamFacs[FACS.lipsPart].toFixed(3)})`);
  // Verify AU26 rig calibration matches 0.335 rad clip jaw-open parity.
  const hb = creatures.heroBindings!();
  assert.ok(hb && hb.au26Scale === AU26_RIG_SCALE);
  assert.ok(Math.abs(1.0 * hb.au26Scale * AU26_SCULPT_MAX - JAW_OPEN_MAX) < 1e-6);

  creatures.dispose();
  env.manager.dispose();
});

test('W3-CHAR-HOOKUP 4: offline & missing-assets graceful fallback preserves procedural lods[3] and untouched F0..F6', async () => {
  // 4A: No ctx.assets at all (offline / standalone / deterministic golden mode).
  {
    const fx = createFourFamilyFixture();
    const creatures = createCreatures({
      scene: fx.scene,
      world: fx.world,
      container: stubContainer(),
      groundHeight: () => 0,
      treeAnchor: () => false,
    }) as DebugCreatures;
    creatures.debug.lodFade = false;
    assert.equal(creatures.c3Binder, null, 'c3Binder is null when ctx.assets is absent');
    assert.equal(creatures.portraitBust!(fx.ids['adult-male']), null);
    assert.equal(creatures.portraitFamily!(fx.ids['adult-male']), 'adult-male');

    await waitForProceduralHero(fx.scene);
    const male = fx.byFamily['adult-male'];
    fx.camera.position.set(male.position[0], 0.55, 1.45);
    fx.camera.lookAt(male.position[0], 0.45, 0);
    fx.camera.updateMatrixWorld(true);
    for (let i = 0; i < 4; i++) {
      const f = fx.makeFrame((i + 1) / 60, male.id, male.id);
      creatures.collectSupports(f);
      creatures.update(f);
    }
    assert.equal(creatures.debug.hero.drawn, 'procedural', 'procedural lods[3] active without assets');
    assert.equal(creatures.heroFamily!(), null, 'heroFamily() null without assets');
    assert.equal(creatures.heroBindings!(), undefined, 'heroBindings() undefined without assets');
    const slot = slotOfHero(fx.scene);
    assert.ok(slot >= 0);
    const facs = readRowFacs(creatures, slot);
    for (let i = 0; i < FACS_COUNT; i++) assert.equal(facs[i], 0, 'F0..F6 stays 0 without ctx.assets (golden parity)');
    creatures.dispose();
    creatures.dispose();
  }

  // 4B: Offline / failing ArtAssetManager manifest -> zero throws, procedural lods[3] preserved.
  {
    const fx = createFourFamilyFixture();
    const offlineIo: AssetIO = {
      now: () => performance.now(),
      async load() { throw new Error('offline'); },
      async decode() { throw new Error('offline'); },
      gpuBytes: () => 0,
      upload() {},
      discard() {},
    };
    const mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io: offlineIo, root: '/' });
    mgr.init('/assets/manifest.json');
    const creatures = createCreatures({
      scene: fx.scene,
      world: fx.world,
      container: stubContainer(),
      groundHeight: () => 0,
      treeAnchor: () => false,
      assets: mgr,
    }) as DebugCreatures;
    creatures.debug.lodFade = false;
    await waitForProceduralHero(fx.scene);
    for (let i = 0; i < 10; i++) mgr.pump(16);

    const male = fx.byFamily['adult-male'];
    fx.camera.position.set(male.position[0], 0.55, 1.45);
    fx.camera.lookAt(male.position[0], 0.45, 0);
    fx.camera.updateMatrixWorld(true);
    for (let i = 0; i < 4; i++) {
      const f = fx.makeFrame((i + 1) / 60, male.id, male.id);
      creatures.collectSupports(f);
      creatures.update(f);
    }
    assert.equal(creatures.debug.hero.drawn, 'procedural', 'offline manifest gracefully falls back to procedural lods[3]');
    assert.equal(creatures.heroFamily!(), null);
    assert.equal(creatures.heroBindings!(), undefined);
    assert.equal(creatures.portraitBust!(male.id), null);
    creatures.dispose();
    mgr.dispose();
  }
});

test('W3-CHAR-HOOKUP R1-1: committed lods[3] surface ownership across upload lag, dissolve pairing, busy delay, cancel, and borrowed fallback', async () => {
  const comp: Compression = { bc: true, etc2: false, astc: false };
  const env = await createRealP1AssetEnv(comp);
  const fx = createFourFamilyFixture();
  const creatures = createCreatures({
    scene: fx.scene,
    world: fx.world,
    container: stubContainer(),
    groundHeight: () => 0,
    treeAnchor: () => false,
    assets: env.manager,
    compression: comp,
  }) as DebugCreatures;
  await waitForProceduralHero(fx.scene);

  // Loading state (before pumping P1 GLBs): procedural lods[3] is committed, so heroFamily() must be null.
  const male = fx.byFamily['adult-male'];
  const female = fx.byFamily['adult-female'];
  const aimAt = (c: Chimp, dist = 1.45) => {
    fx.camera.position.set(c.position[0], 0.55, dist);
    fx.camera.lookAt(c.position[0], 0.45, 0);
    fx.camera.updateMatrixWorld(true);
  };
  let elapsed = 0;
  const tick = (heroId: number, dt = 1 / 60) => {
    elapsed += dt;
    const f = fx.makeFrame(elapsed, heroId, heroId, dt);
    creatures.collectSupports(f);
    creatures.update(f);
  };
  aimAt(male);
  tick(male.id);
  assert.equal(creatures.heroFamily!(), null, 'loading state reports null heroFamily() while procedural is committed');
  assert.equal(creatures.heroBindings!(), undefined, 'loading state reports undefined heroBindings()');

  // Promote both male & female through layer-owned framing + pump.
  await env.pump(120);
  for (let i = 0; i < 6; i++) tick(male.id, 0.25);
  assert.equal(creatures.heroFamily!(), 'adult-male', 'settled on committed adult-male');
  assert.equal(creatures.heroBindings!()!.hasSwellMorph, false, 'adult-male has no swelling morph');
  assert.equal(creatures.outgoingHeroFamily!(), null, 'no outgoing dissolve when settled');
  assert.equal(creatures.outgoingHeroBindings!(), undefined);

  // Preload female through portraitBust so female GLB is resident, then settle on male.
  creatures.portraitBust!(female.id);
  await env.pump(120);
  for (let i = 0; i < 4; i++) tick(male.id, 0.25);
  const maleGeo = creatures.c3Binder!.active('adult-male')!.geometry;
  const femaleGeo = creatures.c3Binder!.active('adult-female')!.geometry;
  assert.notEqual(maleGeo, femaleGeo);

  // Switch focal hero from male -> female with lodFade = true:
  // Frame 1 is the upload frame: lods[3] MUST still be male, so heroFamily() / heroBindings() stay adult-male,
  // and bindingsForMesh on the staged upload candidate MUST return undefined!
  creatures.debug.lodFade = true;
  aimAt(female);
  tick(female.id, 1 / 60);
  const activeUpload = findLod3Mesh(fx.scene)!;
  const grp = fx.scene.getObjectByName('creatures')!;
  const stagedFemaleOnUpload = grp.children.find(c => (c as THREE.InstancedMesh).geometry === femaleGeo) as THREE.InstancedMesh;
  assert.ok(stagedFemaleOnUpload, 'female upload candidate staged in group on upload frame');
  assert.equal(activeUpload.geometry, maleGeo, 'upload frame keeps committed adult-male geometry on lods[3]');
  assert.equal(creatures.heroFamily!(), 'adult-male', 'upload frame heroFamily() stays adult-male');
  assert.equal(creatures.heroBindings!()!.hasSwellMorph, false, 'upload frame heroBindings() matches committed male (no swell)');
  assert.equal(creatures.outgoingHeroFamily!(), null, 'upload frame has no outgoing dissolve yet');
  assert.equal(creatures.bindingsForMesh!(stagedFemaleOnUpload), undefined, 'bindingsForMesh(uploadCandidate) returns undefined during upload');

  // Frame 2: male/female are actively fading across LOD3 (heroLodBusy === true), so commit MUST wait while staged!
  tick(female.id, 1 / 60);
  assert.equal(creatures.heroFamily!(), 'adult-male', 'busy LOD delay keeps heroFamily() on committed adult-male');
  assert.equal(creatures.heroBindings!()!.hasSwellMorph, false, 'busy LOD delay keeps male bindings');
  assert.equal(creatures.outgoingHeroFamily!(), null, 'busy LOD delay has not opened dissolve yet');
  assert.equal(creatures.bindingsForMesh!(stagedFemaleOnUpload), undefined, 'bindingsForMesh(uploadCandidate) stays undefined while busy');

  // Advance at 1/60 s until heroLodBusy clears (K_LOD_FADE = 0.25 s, dt clamped to <= 0.05 s) and female commits
  // into lods[3], opening the cross-fade dissolve with outgoing adult-male on that exact commit frame!
  let commitTicks = 0;
  while (creatures.heroFamily!() !== 'adult-female' && commitTicks < 40) {
    tick(female.id, 1 / 60);
    commitTicks++;
  }
  assert.ok(commitTicks >= 2 && commitTicks < 40, `commit happened cleanly after busy LOD fade (${commitTicks} ticks)`);
  const lod3Meshes = grp.children.filter(c => (c as THREE.InstancedMesh).isInstancedMesh && c.name === 'chimps-lod3-asset') as THREE.InstancedMesh[];
  const femaleMesh = lod3Meshes.find(m => m.geometry === femaleGeo)!;
  const maleMesh = lod3Meshes.find(m => m.geometry === maleGeo)!;
  assert.ok(femaleMesh && maleMesh, 'both female (committed) and male (outgoing) meshes exist during dissolve');
  assert.equal(creatures.heroFamily!(), 'adult-female', 'commit frame heroFamily() flips to adult-female');
  assert.equal(creatures.heroBindings!()!.hasSwellMorph, true, 'commit frame heroBindings() carries female swelling morph');
  assert.equal(creatures.outgoingHeroFamily!(), 'adult-male', 'dissolve exposes outgoing adult-male family');
  assert.equal(creatures.outgoingHeroBindings!()!.hasSwellMorph, false, 'dissolve outgoing bindings match adult-male');
  assert.equal(creatures.bindingsForMesh!(femaleMesh)!.hasSwellMorph, true, 'bindingsForMesh(femaleMesh) -> female');
  assert.equal(creatures.bindingsForMesh!(maleMesh)!.hasSwellMorph, false, 'bindingsForMesh(maleMesh) -> male');

  // Finish dissolve -> outgoing clears AND bindingsForMesh(retiredMale) returns undefined!
  for (let i = 0; i < 40; i++) tick(female.id, 0.05);
  assert.equal(creatures.outgoingHeroFamily!(), null, 'outgoingHeroFamily() clears once dissolve finishes');
  assert.equal(creatures.outgoingHeroBindings!(), undefined);
  assert.equal(creatures.bindingsForMesh!(maleMesh), undefined, 'bindingsForMesh(retiredMesh) returns undefined after dissolve');

  // Settle back on male, then verify upload cancellation detaches staged C3 mesh and clears bindingsForMesh:
  aimAt(male);
  for (let i = 0; i < 40; i++) tick(male.id, 0.05);
  assert.equal(creatures.heroFamily!(), 'adult-male', 'settled back on adult-male');
  assert.equal(creatures.bindingsForMesh!(femaleMesh), undefined, 'retired female mesh has undefined bindingsForMesh');
  aimAt(female);
  tick(female.id, 1 / 60);
  assert.equal(creatures.heroFamily!(), 'adult-male', 'cancelled upload frame 1 stays adult-male');
  assert.equal(creatures.bindingsForMesh!(femaleMesh), undefined, 'staged female upload candidate has undefined bindingsForMesh');
  aimAt(male);
  tick(male.id, 1 / 60);
  assert.equal(creatures.heroFamily!(), 'adult-male', 'cancelled upload never flips to adult-female');
  assert.equal(creatures.heroBindings!()!.hasSwellMorph, false);
  assert.equal(femaleMesh.parent, null, 'cancelled C3 staged mesh is detached from group');
  assert.equal(femaleMesh.visible, false, 'cancelled C3 staged mesh is hidden');
  assert.equal(femaleMesh.count, 0, 'cancelled C3 staged mesh has count 0');
  assert.equal(creatures.bindingsForMesh!(femaleMesh), undefined, 'cancelled C3 mesh has undefined bindingsForMesh');

  creatures.dispose();
  env.manager.dispose();

  // Borrowed-male fallback (BOTH request orders): corrupt only female-lod3 URL.
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const makeBorrowIo = (): AssetIO => ({
    now: () => performance.now(),
    async load(url) {
      if (url.includes('female-lod3')) throw new Error('corrupt female lod3');
      return Uint8Array.from(readPublic(url)).buffer;
    },
    async decode(kind, bytes, _entry, colorSpace) {
      if (kind === 'glb') {
        const gltf = await loader.parseAsync(bytes, '');
        return { scene: gltf.scene, byteLength: bytes.byteLength };
      }
      const tex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64, THREE.RGBAFormat, THREE.UnsignedByteType);
      tex.colorSpace = colorSpace;
      return tex;
    },
    gpuBytes: () => 4096,
    upload() {},
    discard(_k, v) { if (v && typeof (v as { dispose?: () => void }).dispose === 'function') (v as { dispose: () => void }).dispose(); },
  });

  // 1A: Female-first fallback (male slot NEVER requested yet!) + 15-frame dual-surface dissolve into juvenile!
  {
    const borrowMgr = createArtAssetManager(null, {}, comp, null, { io: makeBorrowIo(), root: '/' });
    borrowMgr.init('/assets/manifest.json');
    const fxF = createFourFamilyFixture();
    const crF = createCreatures({
      scene: fxF.scene, world: fxF.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
      assets: borrowMgr, compression: comp,
    }) as DebugCreatures;
    crF.debug.lodFade = false;
    await waitForProceduralHero(fxF.scene);
    let tF = 0;
    const stepF = (c: Chimp, n = 1, dt = 1 / 60) => {
      fxF.camera.position.set(c.position[0], 0.55, 1.45);
      fxF.camera.lookAt(c.position[0], 0.45, 0);
      fxF.camera.updateMatrixWorld(true);
      for (let i = 0; i < n; i++) {
        tF += dt;
        const f = fxF.makeFrame(tF, c.id, c.id, dt);
        crF.collectSupports(f);
        crF.update(f);
      }
    };
    const femChimp = fxF.byFamily['adult-female'];
    // Select female FIRST with zero prior male requests.
    stepF(femChimp, 2);
    for (let i = 0; i < 160; i++) { borrowMgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    stepF(femChimp, 30);

    assert.equal(crF.c3Binder!.active('adult-male'), null, 'female-first: male slot is NOT independently populated');
    const femSlotAsset = crF.c3Binder!.active('adult-female');
    assert.ok(femSlotAsset && femSlotAsset.kind === 'v2' && femSlotAsset.family === 'adult-male' && femSlotAsset.morphs, 'female slot holds fallback male v2 asset');
    const liveFemFallbackMesh = findLod3Mesh(fxF.scene)!;
    assert.equal(liveFemFallbackMesh.geometry, femSlotAsset.geometry, 'female-first: committed lods[3] draws female-slot fallback male geometry');
    assert.equal(crF.heroFamily!(), 'adult-male', 'female-first: heroFamily() reports anatomical adult-male');
    const hbF = crF.heroBindings!();
    assert.ok(hbF, 'female-first: heroBindings() is defined (not undefined)');
    assert.equal(hbF.hasSwellMorph, false, 'female-first: no female swell morph on male fallback');
    assert.equal(hbF.morphPos, femSlotAsset.morphs.posTexture as unknown, 'female-first: heroBindings().morphPos exact identity');
    assert.equal(hbF.morphNrm, femSlotAsset.morphs.nrmTexture as unknown, 'female-first: heroBindings().morphNrm exact identity');
    assert.equal(hbF.morphMeta, femSlotAsset.morphs.metaTexture as unknown, 'female-first: heroBindings().morphMeta exact identity');
    const meshB = crF.bindingsForMesh!(liveFemFallbackMesh);
    assert.ok(meshB && meshB.morphPos === (femSlotAsset.morphs.posTexture as unknown), 'female-first: bindingsForMesh(liveMesh) exact morphPos identity');

    // Preload juvenile so switching the SAME focal ID from female-slot-male -> juvenile triggers 15 dual-surface dissolve frames!
    crF.portraitBust!(fxF.ids.juvenile);
    for (let i = 0; i < 160; i++) { borrowMgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    stepF(femChimp, 4);
    const juvAsset = crF.c3Binder!.active('juvenile');
    assert.ok(juvAsset && juvAsset.kind === 'v2' && juvAsset.family === 'juvenile' && juvAsset.morphs, 'juvenile preloaded');

    crF.debug.lodFade = true;
    // Keep the exact same focal ID and transition its anatomical age to juvenile (no LOD-level fade, pure dual-surface dissolve).
    femChimp.age = 7;
    femChimp.stage = 'juvenile';
    // Frame 1: upload frame — juvenile staged, female-slot-male still committed.
    stepF(femChimp, 1, 1 / 60);
    const grpF = fxF.scene.getObjectByName('creatures')!;
    const juvMesh = grpF.children.find(c => (c as THREE.InstancedMesh).geometry === juvAsset.geometry) as THREE.InstancedMesh;
    assert.ok(juvMesh, 'juvenile staged in group on upload frame');
    assert.equal(crF.heroFamily!(), 'adult-male', 'upload frame stays on outgoing female-slot-male');
    assert.equal(crF.bindingsForMesh!(juvMesh), undefined, 'bindingsForMesh(juvStaged) is undefined on upload frame');

    // Next 15 frames (K_LOD_FADE = 0.25 s at 1/60 s): BOTH juvenile (committed) and female-slot-male (outgoing) draw!
    let dualFrames = 0;
    for (let f = 0; f < 15; f++) {
      stepF(femChimp, 1, 1 / 60);
      assert.equal(juvMesh.count, 1, `dissolve frame ${f + 1}: juvenile mesh nonempty`);
      assert.equal(liveFemFallbackMesh.count, 1, `dissolve frame ${f + 1}: outgoing female-slot-male mesh nonempty`);
      assert.equal(crF.heroFamily!(), 'juvenile', `dissolve frame ${f + 1}: heroFamily() === juvenile`);
      assert.equal(crF.heroBindings!()!.morphPos, juvAsset.morphs.posTexture as unknown, `dissolve frame ${f + 1}: heroBindings() matches juvenile`);
      assert.equal(crF.outgoingHeroFamily!(), 'adult-male', `dissolve frame ${f + 1}: outgoingHeroFamily() === adult-male`);
      const outB = crF.outgoingHeroBindings!();
      assert.ok(outB, `dissolve frame ${f + 1}: outgoingHeroBindings() defined`);
      assert.equal(outB.morphPos, femSlotAsset.morphs.posTexture as unknown, `dissolve frame ${f + 1}: outgoing morphPos exact identity`);
      assert.equal(outB.morphNrm, femSlotAsset.morphs.nrmTexture as unknown, `dissolve frame ${f + 1}: outgoing morphNrm exact identity`);
      assert.equal(outB.morphMeta, femSlotAsset.morphs.metaTexture as unknown, `dissolve frame ${f + 1}: outgoing morphMeta exact identity`);
      assert.equal(crF.bindingsForMesh!(juvMesh)!.morphPos, juvAsset.morphs.posTexture as unknown, `dissolve frame ${f + 1}: bindingsForMesh(juvMesh) exact identity`);
      assert.equal(crF.bindingsForMesh!(liveFemFallbackMesh)!.morphPos, femSlotAsset.morphs.posTexture as unknown, `dissolve frame ${f + 1}: bindingsForMesh(outgoingMesh) exact identity`);
      dualFrames++;
    }
    assert.equal(dualFrames, 15, 'all 15 dual-surface dissolve frames verified');
    // Step past dissolve end -> outgoing retires and bindingsForMesh clears.
    stepF(femChimp, 2, 1 / 60);
    assert.equal(crF.outgoingHeroFamily!(), null, 'outgoingHeroFamily() null after dissolve ends');
    assert.equal(crF.outgoingHeroBindings!(), undefined, 'outgoingHeroBindings() undefined after dissolve ends');
    assert.equal(crF.bindingsForMesh!(liveFemFallbackMesh), undefined, 'bindingsForMesh(retiredFallback) undefined after dissolve');
    crF.dispose();
    borrowMgr.dispose();
  }

  // 1B: Male-loaded-first, then female-lod3 failure -> exact bank object identity against female slot's drawn asset!
  {
    const borrowMgr = createArtAssetManager(null, {}, comp, null, { io: makeBorrowIo(), root: '/' });
    borrowMgr.init('/assets/manifest.json');
    const fxB = createFourFamilyFixture();
    const crB = createCreatures({
      scene: fxB.scene, world: fxB.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
      assets: borrowMgr, compression: comp,
    }) as DebugCreatures;
    crB.debug.lodFade = false;
    await waitForProceduralHero(fxB.scene);
    let tB = 0;
    const runB = (c: Chimp, n = 4) => {
      fxB.camera.position.set(c.position[0], 0.55, 1.45);
      fxB.camera.lookAt(c.position[0], 0.45, 0);
      fxB.camera.updateMatrixWorld(true);
      for (let i = 0; i < n; i++) {
        tB += 1 / 60;
        const f = fxB.makeFrame(tB, c.id, c.id);
        crB.collectSupports(f);
        crB.update(f);
      }
    };
    runB(fxB.byFamily['adult-male'], 2);
    for (let i = 0; i < 120; i++) { borrowMgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    runB(fxB.byFamily['adult-female'], 4);
    for (let i = 0; i < 80; i++) { borrowMgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    runB(fxB.byFamily['adult-female'], 6);
    const activeFemAsset = crB.c3Binder!.active('adult-female')!;
    const liveMesh = findLod3Mesh(fxB.scene)!;
    assert.equal(liveMesh.geometry, activeFemAsset.geometry, 'male-first: committed lods[3] draws female-slot asset geometry');
    assert.equal(crB.heroFamily!(), 'adult-male', 'male-first: borrowed male fallback reports actual committed adult-male family');
    const hbB = crB.heroBindings!()!;
    assert.equal(hbB.hasSwellMorph, false, 'male-first: no female swell morph');
    assert.equal(hbB.morphPos, activeFemAsset.morphs!.posTexture as unknown, 'male-first: heroBindings().morphPos exact identity with displayed asset');
    assert.equal(hbB.morphNrm, activeFemAsset.morphs!.nrmTexture as unknown, 'male-first: heroBindings().morphNrm exact identity with displayed asset');
    assert.equal(hbB.morphMeta, activeFemAsset.morphs!.metaTexture as unknown, 'male-first: heroBindings().morphMeta exact identity with displayed asset');
    assert.equal(crB.bindingsForMesh!(liveMesh)!.morphPos, activeFemAsset.morphs!.posTexture as unknown, 'male-first: bindingsForMesh(liveMesh) exact identity');
    crB.dispose();
    borrowMgr.dispose();
  }
});

test('W3-CHAR-HOOKUP R1-2: legacy-only manifest stays single-owner with zero C3 requests, zero F0..F6, golden parity, and balanced release; failed v2->v1 keeps F0..F6 zero', async () => {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const fullManifest = JSON.parse(readPublic('assets/manifest.json').toString('utf8')) as AssetManifest;
  const legacyEntry = fullManifest.entries.find(a => a.id === LEGACY_HERO_ID);
  assert.ok(legacyEntry, 'manifest contains LEGACY_HERO_ID');

  // 2A: Legacy-only manifest on createStage() -> exact 1 LEGACY_HERO_ID request, 0 C3 requests, exact golden hash, 0 F0..F6, balanced release.
  {
    const legacyManifest: AssetManifest = { ...fullManifest, entries: [legacyEntry] };
    const manifestBytes = Buffer.from(JSON.stringify(legacyManifest), 'utf8');
    const io: AssetIO = {
      now: () => performance.now(),
      async load(url) {
        if (url.endsWith('manifest.json')) return Uint8Array.from(manifestBytes).buffer;
        return Uint8Array.from(readPublic(url)).buffer;
      },
      async decode(kind, bytes) {
        if (kind === 'glb') {
          const gltf = await loader.parseAsync(bytes, '');
          return { scene: gltf.scene, byteLength: bytes.byteLength };
        }
        return new THREE.DataTexture(new Uint8Array(16), 2, 2);
      },
      gpuBytes: () => 4096,
      upload() {},
      discard() {},
    };
    const mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io, root: '/' });
    const reqCounts = new Map<string, number>();
    const relCounts = new Map<string, number>();
    const origReq = mgr.request.bind(mgr);
    const origRel = mgr.release.bind(mgr);
    mgr.request = (id, p) => { reqCounts.set(id, (reqCounts.get(id) ?? 0) + 1); return origReq(id, p); };
    mgr.release = (id) => { relCounts.set(id, (relCounts.get(id) ?? 0) + 1); return origRel(id); };
    mgr.init('/assets/manifest.json');

    const stage = createStage({ assets: mgr });
    await stage.ready();
    for (let i = 0; i < 60; i++) { mgr.pump(16); await new Promise(r => setTimeout(r, 1)); }

    // Calling portraitBust across multiple chimps on a legacy-only manifest must NOT fire any C3 requests.
    for (let k = 0; k < 4; k++) {
      assert.equal(stage.layer.portraitBust!(stage.ids[k]), null, 'legacy-only portraitBust returns null');
    }

    const hash = createHash('sha256');
    const run = (frames: number) => {
      for (let f = 0; f < frames; f++) {
        stage.step(1 / 60);
        stage.hashRows(hash);
      }
    };
    run(300);
    stage.layer.debug.idleForce = { kind: IDLE.scratch };
    run(240);
    stage.layer.debug.idleForce = undefined;
    run(60);

    assert.equal(hash.digest('hex'), '3fa253a3638b01ccc313bb08b0bcf05d7bea499796295390df18c301f3025b50', 'legacy-only manifest preserves bit-exact C2-E golden hash');
    assert.equal(stage.layer.heroFamily!(), null, 'legacy-only heroFamily() is null');
    assert.equal(stage.layer.heroBindings!(), undefined, 'legacy-only heroBindings() is undefined');
    const rowData = stage.layer.gpu!.rows.image.data as Float32Array;
    let nonzeroFacs = 0;
    for (let s = 0; s < stage.ids.length; s++) {
      const o = (s * ROW_TEXELS + ROW.F0) * 4;
      for (let k = 0; k < FACS_COUNT; k++) if (rowData[o + k] !== 0) nonzeroFacs++;
    }
    assert.equal(nonzeroFacs, 0, 'legacy-only manifest leaves all F0..F6 FACS rows zero');
    assert.equal(reqCounts.get(LEGACY_HERO_ID), 1, 'exact 1 request for LEGACY_HERO_ID (single owner)');
    assert.equal(reqCounts.size, 1, `zero C3 family/texture/bust requests on legacy-only manifest (got ${[...reqCounts.keys()].join(', ')})`);

    stage.dispose();
    stage.dispose();
    assert.equal(relCounts.get(LEGACY_HERO_ID), 1, 'balanced release(LEGACY_HERO_ID) on dispose (idempotent)');
    mgr.dispose();
  }

  // 2B: v2 manifest where all v2 GLBs fail and c3Binder falls back to v1 -> F0..F6 stays 0, heroFamily() stays null!
  {
    const ioFailV2: AssetIO = {
      now: () => performance.now(),
      async load(url) {
        if (url.includes('models/chimp/') && url.endsWith('.glb')) throw new Error('v2 glb unavailable');
        return Uint8Array.from(readPublic(url)).buffer;
      },
      async decode(kind, bytes, _entry, colorSpace) {
        if (kind === 'glb') {
          const gltf = await loader.parseAsync(bytes, '');
          return { scene: gltf.scene, byteLength: bytes.byteLength };
        }
        const tex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64, THREE.RGBAFormat, THREE.UnsignedByteType);
        tex.colorSpace = colorSpace;
        return tex;
      },
      gpuBytes: () => 4096,
      upload() {},
      discard() {},
    };
    const mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io: ioFailV2, root: '/' });
    mgr.init('/assets/manifest.json');
    const fx = createFourFamilyFixture();
    const creatures = createCreatures({
      scene: fx.scene, world: fx.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
      assets: mgr, compression: { bc: false, etc2: false, astc: false },
    }) as DebugCreatures;
    creatures.debug.lodFade = false;
    await waitForProceduralHero(fx.scene);

    const male = fx.byFamily['adult-male'];
    male.action = 'display';
    male.mood = 'fearful';
    male.vocal = 'scream';
    male.vocalUntil = fx.world.time + 5;
    fx.camera.position.set(male.position[0], 0.55, 1.45);
    fx.camera.lookAt(male.position[0], 0.45, 0);
    fx.camera.updateMatrixWorld(true);

    let elapsed = 0;
    const step = (n: number) => {
      for (let i = 0; i < n; i++) {
        elapsed += 1 / 60;
        const f = fx.makeFrame(elapsed, male.id, male.id);
        creatures.collectSupports(f);
        creatures.update(f);
      }
    };
    step(2);
    for (let i = 0; i < 120; i++) { mgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    step(15);

    const active = creatures.c3Binder!.active('adult-male');
    assert.ok(active && active.kind === 'v1', 'c3Binder fell back to v1 hero after v2 GLB failure');
    assert.equal(creatures.heroFamily!(), null, 'v1 fallback does not advertise v2 heroFamily()');
    assert.equal(creatures.heroBindings!(), undefined, 'v1 fallback does not advertise v2 heroBindings()');
    const slot = slotOfHero(fx.scene);
    assert.ok(slot >= 0);
    const facs = readRowFacs(creatures, slot);
    for (let i = 0; i < FACS_COUNT; i++) assert.equal(facs[i], 0, `FACS[${i}] stays 0 on v1 fallback`);

    creatures.dispose();
    mgr.dispose();
  }
});

test('W3-CHAR-HOOKUP R1-3: single terminal geometry owner (0 mid-lifetime / exact 1 terminal dispose) & cancelled staged mesh cleanup', async () => {
  const trackDispose = (geo: THREE.BufferGeometry) => {
    let count = 0;
    geo.addEventListener('dispose', () => { count++; });
    return () => count;
  };

  // 3A: 0-swap offline run -> procedural geometry disposed exact 1 time on dispose(), 0 extra on 2nd dispose(), group empty.
  {
    const fx = createFourFamilyFixture();
    const creatures = createCreatures({
      scene: fx.scene, world: fx.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
    }) as DebugCreatures;
    await waitForProceduralHero(fx.scene);
    const grp = fx.scene.getObjectByName('creatures')!;
    const procMesh = findLod3Mesh(fx.scene)!;
    assert.equal(procMesh.name, 'chimps-lod3');
    const procDisposes = trackDispose(procMesh.geometry);
    creatures.dispose();
    assert.equal(procDisposes(), 1, 'offline procedural geometry disposed exact 1 time');
    assert.equal(grp.children.length, 0, 'group cleared on dispose()');
    creatures.dispose();
    assert.equal(procDisposes(), 1, 'idempotent second dispose() does not double-dispose procedural geometry');
  }

  // 3B: 5-cycle prefer toggle (asset <-> procedural) + cancelled C3 & procedural uploads -> exact 1 terminal dispose per geometry, 0 abandoned meshes.
  {
    const comp: Compression = { bc: true, etc2: false, astc: false };
    const env = await createRealP1AssetEnv(comp);
    const fx = createFourFamilyFixture();
    const creatures = createCreatures({
      scene: fx.scene, world: fx.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
      assets: env.manager, compression: comp,
    }) as DebugCreatures;
    await waitForProceduralHero(fx.scene);
    const grp = fx.scene.getObjectByName('creatures')!;
    const procMesh = findLod3Mesh(fx.scene)!;
    const procGeo = procMesh.geometry;
    const procDisposes = trackDispose(procGeo);

    const male = fx.byFamily['adult-male'];
    const female = fx.byFamily['adult-female'];
    const aimAt = (c: Chimp) => {
      fx.camera.position.set(c.position[0], 0.55, 1.45);
      fx.camera.lookAt(c.position[0], 0.45, 0);
      fx.camera.updateMatrixWorld(true);
    };
    let elapsed = 0;
    const tick = (heroId: number, dt = 1 / 60) => {
      elapsed += dt;
      const f = fx.makeFrame(elapsed, heroId, heroId, dt);
      creatures.collectSupports(f);
      creatures.update(f);
    };

    // Promote male & female.
    aimAt(male);
    tick(male.id);
    creatures.portraitBust!(female.id);
    await env.pump(120);
    for (let i = 0; i < 6; i++) tick(male.id, 0.25);

    const maleGeo = creatures.c3Binder!.active('adult-male')!.geometry;
    const femaleGeo = creatures.c3Binder!.active('adult-female')!.geometry;
    const maleDisposes = trackDispose(maleGeo);
    const femaleDisposes = trackDispose(femaleGeo);

    // 5 full cycles of asset <-> procedural with lodFade = true + portrait() wrapper transitions:
    // procedural MUST NOT dispose mid-lifetime, and every superseded portrait() wrapper MUST dispose cleanly!
    creatures.debug.lodFade = true;
    const portraitSubj = { head: new THREE.Vector3(), face: new THREE.Vector3(), up: new THREE.Vector3(), size: 1 };
    const seenPortraitWrappers = new Set<THREE.BufferGeometry>();
    let portraitWrapperDisposes = 0;
    const samplePortraitWrapper = () => {
      creatures.portrait!(male.id, portraitSubj);
      const pm = fx.scene.getObjectByName('chimp-portrait') as THREE.InstancedMesh | undefined;
      if (pm && !seenPortraitWrappers.has(pm.geometry)) {
        seenPortraitWrappers.add(pm.geometry);
        pm.geometry.addEventListener('dispose', () => { portraitWrapperDisposes++; });
      }
    };
    samplePortraitWrapper();
    for (let cycle = 0; cycle < 5; cycle++) {
      creatures.debug.hero.prefer = 'procedural';
      for (let i = 0; i < 30; i++) tick(male.id, 0.05);
      samplePortraitWrapper();
      assert.equal(creatures.debug.hero.drawn, 'procedural', `cycle ${cycle}: switched to procedural`);
      assert.equal(procDisposes(), 0, `cycle ${cycle}: procedural not disposed while active`);
      creatures.debug.hero.prefer = 'asset';
      for (let i = 0; i < 30; i++) tick(male.id, 0.05);
      samplePortraitWrapper();
      assert.equal(creatures.debug.hero.drawn, 'asset', `cycle ${cycle}: switched back to asset`);
      assert.equal(procDisposes(), 0, `cycle ${cycle}: procedural NOT disposed mid-lifetime`);
      assert.equal(maleDisposes(), 0, `cycle ${cycle}: male C3 geo NOT disposed mid-lifetime`);
    }
    assert.ok(seenPortraitWrappers.size >= 6, `portrait() created multiple wrappers across source switches (${seenPortraitWrappers.size})`);
    assert.equal(portraitWrapperDisposes, seenPortraitWrappers.size - 1, 'all superseded portrait() wrappers disposed immediately on switch');

    // Cancelled C3 upload (male -> female -> male) AND cancelled procedural upload (male -> procedural -> male):
    aimAt(female);
    tick(female.id, 1 / 60); // stages female (never committed before!)
    const stagedFemaleMesh = grp.children.find(c => (c as THREE.InstancedMesh).geometry === femaleGeo) as THREE.InstancedMesh;
    assert.ok(stagedFemaleMesh, 'female upload candidate temporarily attached during upload frame');
    assert.equal(creatures.bindingsForMesh!(stagedFemaleMesh), undefined, 'staged C3 upload candidate has undefined bindingsForMesh');
    aimAt(male);
    tick(male.id, 1 / 60); // cancels female
    assert.equal(stagedFemaleMesh.parent, null, 'cancelled C3 upload candidate detached from group');
    assert.equal(stagedFemaleMesh.visible, false, 'cancelled C3 female mesh is hidden');
    assert.equal(stagedFemaleMesh.count, 0, 'cancelled C3 female mesh count is 0');
    assert.equal(creatures.bindingsForMesh!(stagedFemaleMesh), undefined, 'cancelled C3 upload candidate has undefined bindingsForMesh');

    creatures.debug.hero.prefer = 'procedural';
    tick(male.id, 1 / 60); // stages procedural
    creatures.debug.hero.prefer = 'asset';
    for (let i = 0; i < 60; i++) tick(male.id, 1 / 60); // cancels procedural & settles

    // Verify 0 abandoned visible/staged meshes in group.
    const abandonedFemale = grp.children.find(c => (c as THREE.InstancedMesh).geometry === femaleGeo);
    assert.equal(abandonedFemale, undefined, 'cancelled C3 female mesh absent from group');
    const abandonedProc = grp.children.find(c => (c as THREE.InstancedMesh).geometry === procGeo);
    assert.equal(abandonedProc, undefined, 'cancelled procedural hero mesh removed from group');

    // Reusing the previously cancelled female family later still reattaches the cached mesh cleanly!
    aimAt(female);
    for (let i = 0; i < 40; i++) tick(female.id, 0.05);
    assert.equal(stagedFemaleMesh.parent, grp, 'cached C3 female mesh reattached cleanly on later commit');
    assert.equal(creatures.heroFamily!(), 'adult-female', 'female commits cleanly after prior cancellation');
    assert.equal(creatures.bindingsForMesh!(stagedFemaleMesh)!.hasSwellMorph, true, 'reused female mesh gets live bindingsForMesh');

    // Terminal dispose(): every geometry & final portrait wrapper disposed exact 1 time, group completely empty!
    creatures.dispose();
    assert.equal(procDisposes(), 1, 'procedural disposed exact 1 time at terminal dispose()');
    assert.equal(maleDisposes(), 1, 'male C3 geo disposed exact 1 time (by c3Binder.dispose)');
    assert.equal(femaleDisposes(), 1, 'female C3 geo disposed exact 1 time (by c3Binder.dispose)');
    assert.equal(portraitWrapperDisposes, seenPortraitWrappers.size, 'every portrait() wrapper disposed exact 1 time by teardown');
    assert.equal(grp.children.length, 0, 'group.children empty after dispose()');
    assert.equal(creatures.bindingsForMesh!(stagedFemaleMesh), undefined, 'post-dispose bindingsForMesh returns undefined');
    creatures.dispose();
    assert.equal(procDisposes(), 1, 'second dispose() is idempotent for procedural');
    assert.equal(maleDisposes(), 1, 'second dispose() is idempotent for male');
    assert.equal(femaleDisposes(), 1, 'second dispose() is idempotent for female');
    env.manager.dispose();
  }
});

test('W3-CHAR-HOOKUP R1-4: portraitFamily(id) & portraitBust(id) validate live world.chimps membership and invalid IDs', async () => {
  const comp: Compression = { bc: true, etc2: false, astc: false };
  const env = await createRealP1AssetEnv(comp);
  const fx = createFourFamilyFixture();
  const creatures = createCreatures({
    scene: fx.scene, world: fx.world, container: stubContainer(), groundHeight: () => 0, treeAnchor: () => false,
    assets: env.manager, compression: comp,
  }) as DebugCreatures;
  await waitForProceduralHero(fx.scene);

  for (const fam of CHIMP_FAMILIES) creatures.portraitBust!(fx.ids[fam]);
  await env.pump(160);
  // Populate anims via one update so anims.get(id) has entries for all 4 chimps.
  const f0 = fx.makeFrame(1 / 60, fx.ids['adult-male'], fx.ids['adult-male']);
  creatures.collectSupports(f0);
  creatures.update(f0);

  const infant = fx.byFamily.infant;
  const juv = fx.byFamily.juvenile;
  assert.equal(creatures.portraitFamily!(infant.id), 'infant');
  assert.ok(creatures.portraitBust!(infant.id));
  assert.equal(creatures.portraitFamily!(juv.id), 'juvenile');
  assert.ok(creatures.portraitBust!(juv.id));

  // Kill infant -> after update(), both portraitFamily & portraitBust must return null.
  infant.alive = false;
  const f1 = fx.makeFrame(2 / 60, fx.ids['adult-male'], fx.ids['adult-male']);
  creatures.collectSupports(f1);
  creatures.update(f1);
  assert.equal(creatures.portraitFamily!(infant.id), null, 'dead infant returns null portraitFamily');
  assert.equal(creatures.portraitBust!(infant.id), null, 'dead infant returns null portraitBust');

  // Remove juvenile from world.chimps BEFORE next update() -> must immediately return null!
  const juvIdx = fx.world.chimps.indexOf(juv);
  assert.ok(juvIdx >= 0);
  fx.world.chimps.splice(juvIdx, 1);
  assert.equal(creatures.portraitFamily!(juv.id), null, 'removed juvenile immediately returns null portraitFamily before update()');
  assert.equal(creatures.portraitBust!(juv.id), null, 'removed juvenile immediately returns null portraitBust before update()');

  // Non-integer / non-finite / negative / absent IDs -> null.
  for (const badId of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5, 99999]) {
    assert.equal(creatures.portraitFamily!(badId), null, `bad id ${String(badId)} returns null portraitFamily`);
    assert.equal(creatures.portraitBust!(badId), null, `bad id ${String(badId)} returns null portraitBust`);
  }

  // Living adult-male still works until dispose().
  assert.equal(creatures.portraitFamily!(fx.ids['adult-male']), 'adult-male');
  assert.ok(creatures.portraitBust!(fx.ids['adult-male']));
  creatures.dispose();
  assert.equal(creatures.portraitFamily!(fx.ids['adult-male']), null, 'post-dispose portraitFamily returns null');
  assert.equal(creatures.portraitBust!(fx.ids['adult-male']), null, 'post-dispose portraitBust returns null');
  env.manager.dispose();
});

test('W3-CHAR-HOOKUP 5 (GP-1): 10,000 frames with layer-owned 4-family C3 promotion, live switching + F0..F6 FACS updates (vs matched control) allocate <= 65,536 B and trigger 0 GC', () => {
  // Run each mode (C3 4-family + matched no-manager control) in its own isolated --expose-gc child process so V8
  // state and test-runner garbage are excluded. Promotion is 100% layer-owned (no external promoteAll/requestAll).
  const runProbe = (withMgr: boolean) => {
    const script = `
      import { readFileSync } from 'node:fs';
      import { PerformanceObserver, performance } from 'node:perf_hooks';
      import v8 from 'node:v8';
      import * as THREE from 'three';
      import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
      import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
      import { createArtAssetManager } from './src/render/assets/index.ts';
      import { CHIMP_FAMILIES } from './src/render/creatures/body-hero.ts';
      import { FACS_COUNT, ROW, ROW_TEXELS } from './src/render/creatures/rig.ts';
      import { createStage } from './tests/helpers/creature-stage.ts';

      const withMgr = ${withMgr ? 'true' : 'false'};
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

      let mgr = null;
      if (withMgr) {
        await MeshoptDecoder.ready;
        const loader = new GLTFLoader();
        loader.setMeshoptDecoder(MeshoptDecoder);
        const PUBLIC = new URL('./public/', import.meta.url);
        const io = {
          now: () => performance.now(),
          async load(url) { return Uint8Array.from(readFileSync(new URL(url.replace(/^\\//, ''), PUBLIC))).buffer; },
          async decode(kind, bytes, _entry, colorSpace) {
            if (kind === 'glb') {
              const gltf = await loader.parseAsync(bytes, '');
              return { scene: gltf.scene, byteLength: bytes.byteLength };
            }
            const tex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64, THREE.RGBAFormat, THREE.UnsignedByteType);
            tex.colorSpace = colorSpace;
            return tex;
          },
          gpuBytes: () => 4096,
          upload() {},
          discard(_k, v) { if (v && typeof v.dispose === 'function') v.dispose(); },
        };
        mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io, root: '/' });
        mgr.init('/assets/manifest.json');
      }

      const stage = createStage({ assets: mgr ?? undefined });
      await stage.ready();
      stage.layer.debug.lodFade = false;
      // Frame all 4 foreground families above HERO_ENTER_PX (420 px) including the smaller infant (~0.45 m at 1.2 m).
      stage.camera.position.set(0, 0.75, 0);
      stage.camera.lookAt(0, 0.35, -3);
      stage.camera.updateMatrixWorld(true);

      const specs = [[18, 'male', -0.45], [16, 'female', -0.15], [7, 'male', 0.15], [2, 'female', 0.45]];
      const staticIds = [...stage.roles.forage, ...stage.roles.rest].slice(0, 4);
      const heroIds = [];
      for (let i = 0; i < 4; i++) {
        const c = stage.world.chimps.find(ch => ch.id === staticIds[i]);
        c.age = specs[i][0];
        c.sex = specs[i][1];
        c.stage = c.age < 5 ? 'infant' : c.age < 9 ? 'juvenile' : 'adult';
        c.position[0] = specs[i][2];
        c.position[1] = 0;
        c.position[2] = -1.2;
        heroIds.push(c.id);
      }

      const rawUpdate = stage.layer.update;
      stage.layer.update = (f) => { stage.layer.collectSupports(f); rawUpdate(f); };
      const stepWithHero = (i, shift) => {
        stage.frame.heroHint = heroIds[(i >> shift) & 3];
        stage.step(1 / 60);
      };

      // Layer-owned discovery & promotion (zero external c3Binder.requestAllFamilies / promoteAll calls).
      if (mgr) {
        for (let k = 0; k < 4; k++) {
          stage.frame.heroHint = heroIds[k];
          stage.step(1 / 60);
          for (let p = 0; p < 120; p++) { mgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
          for (let s = 0; s < 20; s++) stage.step(1 / 60);
        }
      }

      const grp = stage.scene.getObjectByName('creatures');
      const famGeos = withMgr ? CHIMP_FAMILIES.map(f => stage.layer.c3Binder.active(f)?.geometry ?? null) : [];
      const famMeshes = withMgr ? famGeos.map(g => {
        for (let j = 0; j < grp.children.length; j++) {
          const m = grp.children[j];
          if (m.isInstancedMesh && m.name === 'chimps-lod3-asset' && m.geometry === g) return m;
        }
        return null;
      }) : [];

      for (let i = 0; i < 4000; i++) stepWithHero(i, 2);
      // After warmup every promoted family has its cached lods[3] mesh attached; verify exact geometry binding.
      if (withMgr) {
        for (let idx = 0; idx < 4; idx++) {
          if (!famMeshes[idx]) {
            for (let j = 0; j < grp.children.length; j++) {
              const m = grp.children[j];
              if (m.isInstancedMesh && m.name === 'chimps-lod3-asset' && m.geometry === famGeos[idx]) famMeshes[idx] = m;
            }
          }
          if (!famMeshes[idx] || famMeshes[idx].geometry !== famGeos[idx]) throw new Error('missing C3 lod3 mesh for family ' + idx);
        }
      }

      const rowData = stage.layer.gpu.rows.image.data;
      const nAnimals = stage.ids.length;
      const snapFacs = (out) => {
        let nonzero = 0;
        for (let s = 0; s < nAnimals; s++) {
          const base = (s * ROW_TEXELS + ROW.F0) * 4;
          for (let k = 0; k < FACS_COUNT; k++) {
            const v = rowData[base + k];
            out[s * FACS_COUNT + k] = v;
            if (Math.abs(v) > 1e-4) nonzero++;
          }
        }
        return nonzero;
      };
      const facsStart = new Float32Array(nAnimals * FACS_COUNT);
      const facsEnd = new Float32Array(nAnimals * FACS_COUNT);
      const masks = new Int32Array(2);
      function runMeasured(n, shift) {
        let fm = 0;
        let gm = 0;
        for (let i = 0; i < n; i++) {
          stage.frame.heroHint = heroIds[(i >> shift) & 3];
          stage.step(1 / 60);
          const f = stage.layer.heroFamily();
          if (f !== null) {
            const idx = f === 'adult-male' ? 0 : f === 'adult-female' ? 1 : f === 'juvenile' ? 2 : 3;
            fm |= 1 << idx;
            const m = famMeshes[idx];
            if (m && m.count > 0 && m.visible) gm |= 1 << idx;
          }
        }
        masks[0] = fm;
        masks[1] = gm;
      }
      runMeasured(500, 2);
      const nonzeroBefore = snapFacs(facsStart);
      const swapsBefore = stage.layer.debug.hero.swaps;
      const hasBindings = !!stage.layer.heroBindings();

      collect(); collect();
      const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
      const before = newSpace(), t0 = performance.now();
      runMeasured(10000, 4);
      const t1 = performance.now(), after = newSpace();
      const famMask = masks[0];
      const geoMatchMask = masks[1];
      await new Promise(r => setTimeout(r, 40));
      obs.disconnect();

      const nonzeroAfter = snapFacs(facsEnd);
      let facsDeltaCount = 0;
      let maxFacsDelta = 0;
      for (let k = 0; k < facsStart.length; k++) {
        const d = Math.abs(facsEnd[k] - facsStart[k]);
        if (d > 1e-4) facsDeltaCount++;
        if (d > maxFacsDelta) maxFacsDelta = d;
      }
      const during = gcs.filter(t => t >= t0 && t <= t1);
      const swapsDelta = stage.layer.debug.hero.swaps - swapsBefore;
      process.stdout.write(JSON.stringify({
        gc: during.length,
        newSpaceGrowth: Math.max(0, after - before - overhead),
        swapsDelta,
        hasBindings,
        famMask,
        geoMatchMask,
        nonzeroBefore,
        nonzeroAfter,
        facsDeltaCount,
        maxFacsDelta,
      }) + '\\n');
      stage.dispose();
      if (mgr) mgr.dispose();
    `;
    // Use synchronous TurboFan tier-up so warmup deterministically compiles hot paths (e.g. rotinert.ts:conjMulS)
    // before measurement instead of racing V8's background compiler thread; real allocations & GC are unchanged.
    const r = spawnSync(process.execPath, [
      '--expose-gc', '--no-concurrent-recompilation', '--import', 'tsx', '--input-type=module', '-e', script,
    ], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(r.status, 0, r.stderr.slice(-2000));
    return JSON.parse(r.stdout.trim().split('\n').pop()!) as {
      gc: number; newSpaceGrowth: number; swapsDelta: number; hasBindings: boolean;
      famMask: number; geoMatchMask: number; nonzeroBefore: number; nonzeroAfter: number;
      facsDeltaCount: number; maxFacsDelta: number;
    };
  };

  const ctrl = runProbe(false);
  assert.equal(ctrl.hasBindings, false, 'no-manager control has no C3 bindings');
  assert.equal(ctrl.famMask, 0, 'no-manager control reports null heroFamily()');
  assert.equal(ctrl.nonzeroBefore, 0, 'no-manager control keeps F0..F6 zero');
  assert.equal(ctrl.nonzeroAfter, 0, 'no-manager control keeps F0..F6 zero');
  assert.equal(ctrl.gc, 0, `control expected 0 GC collections, got ${ctrl.gc}`);
  assert.ok(ctrl.newSpaceGrowth <= 65_536, `control expected <= 65,536 B new-space growth, got ${ctrl.newSpaceGrowth} B`);

  const c3 = runProbe(true);
  assert.equal(c3.hasBindings, true, 'C3 v2 hero bindings active during GP-1 probe');
  assert.equal(c3.famMask, 0b1111, `all 4 families promoted & committed inside measured window (famMask=0b${c3.famMask.toString(2)})`);
  assert.equal(c3.geoMatchMask, 0b1111, `all 4 families rendered nonempty matching lods[3] geometry (geoMatchMask=0b${c3.geoMatchMask.toString(2)})`);
  assert.ok(c3.swapsDelta >= 500, `active 4-family C3 hero swaps occurred during measured window (swapsDelta=${c3.swapsDelta})`);
  assert.ok(c3.nonzeroBefore > 0 && c3.nonzeroAfter > 0, `live F0..F6 FACS rows populated (${c3.nonzeroBefore} -> ${c3.nonzeroAfter})`);
  assert.ok(c3.facsDeltaCount > 0 && c3.maxFacsDelta > 0.05, `F0..F6 FACS rows actively updated inside window (changed=${c3.facsDeltaCount}, maxDelta=${c3.maxFacsDelta.toFixed(3)})`);
  assert.equal(c3.gc, 0, `expected 0 GC collections in 10,000 C3 4-family frames, got ${c3.gc}`);
  assert.ok(c3.newSpaceGrowth <= 65_536, `expected <= 65,536 B new-space growth in 10,000 C3 4-family frames, got ${c3.newSpaceGrowth} B`);
});
