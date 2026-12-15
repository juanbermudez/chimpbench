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
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  createArtAssetManager, type AssetIO, type Compression,
} from '../src/render/assets';
import { createCreatures, type CreatureFrame, type CreatureLayer } from '../src/render/creatures';
import {
  CHIMP_FAMILIES, PORTRAIT_BUST_MAX_VERTICES, validatePortraitBust, type ChimpFamily,
} from '../src/render/creatures/body-hero';
import { AU26_RIG_SCALE, AU26_SCULPT_MAX, JAW_OPEN_MAX } from '../src/render/creatures/c3-hero-binder';
import { FACS } from '../src/render/creatures/face';
import { FACS_COUNT, ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { createWorld } from '../src/simulation';
import type { Chimp, World } from '../src/types';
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
      assert.equal(creatures.heroBindings!(), undefined, 'heroBindings() returns undefined while procedural hero is preferred');
      const procLod3 = findLod3Mesh(fx.scene);
      assert.ok(procLod3 && procLod3.name === 'chimps-lod3', 'procedural lods[3] active');

      creatures.debug.hero.prefer = 'asset';
      step(maleId, 4);
      assert.equal(creatures.debug.hero.drawn, 'asset', 'restoring prefer = asset returns to C3 v2 hero');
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
    'adult-male': 3657,
    'adult-female': 3657,
    juvenile: 2557,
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

  // Verify exact <6,000-vertex bust counts for all 4 families + standalone 5,262 fallback!
  for (const fam of CHIMP_FAMILIES) {
    const bust = creatures.portraitBust!(fx.ids[fam]);
    assert.ok(bust, `${fam}: portraitBust(id) returned geometry`);
    const vCount = bust.getAttribute('position').count;
    assert.equal(vCount, expectedBustVerts[fam], `${fam}: exact P1 R4 bust vertex count ${expectedBustVerts[fam]}`);
    assert.ok(vCount < PORTRAIT_BUST_MAX_VERTICES);
    assert.deepEqual(validatePortraitBust(bust), []);
  }
  // Clear female family bust -> portraitBust(femaleId) falls back to standalone 5,262-vertex bust!
  assert.equal(creatures.c3Binder!.setPortraitBust('adult-female', null), true);
  const fallbackBust = creatures.portraitBust!(fx.ids['adult-female']);
  assert.ok(fallbackBust, 'fallback to standalone bust when family bust cleared');
  assert.equal(fallbackBust.getAttribute('position').count, 5262, 'standalone bust fallback has 5,262 vertices');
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
    assert.equal(creatures.heroBindings!(), undefined);
    assert.equal(creatures.portraitBust!(male.id), null);
    creatures.dispose();
    mgr.dispose();
  }
});

test('W3-CHAR-HOOKUP 5 (GP-1): 10,000 frames with active C3 4-family hero switching + F0..F6 FACS updates allocate <= 65,536 B and trigger 0 GC', () => {
  // Run in an isolated child process with --expose-gc (matching tests/render-alloc.test.ts) so test-runner
  // allocations are excluded: 2,000 warm-up frames + 10,000 measured frames actively cycling heroHint across
  // all 4 promoted P1 R4 families with live F0..F6 FACS row updates.
  const script = `
    import { readFileSync } from 'node:fs';
    import { PerformanceObserver, performance } from 'node:perf_hooks';
    import v8 from 'node:v8';
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
    import { createArtAssetManager } from './src/render/assets/index.ts';
    import { V2_TIER_DISSOLVE_S } from './src/render/creatures/body-hero.ts';
    import { createStage } from './tests/helpers/creature-stage.ts';

    const collect = globalThis.gc;
    if (!collect) throw new Error('needs --expose-gc');
    const newSpace = () => {
      const s = v8.getHeapSpaceStatistics();
      for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size;
      return -1;
    };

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
    const mgr = createArtAssetManager(null, {}, { bc: false, etc2: false, astc: false }, null, { io, root: '/' });
    mgr.init('/assets/manifest.json');

    const stage = createStage({ assets: mgr });
    await stage.ready();
    stage.layer.debug.lodFade = false;

    // Place 4 stationary foreground animals at hero distance covering all 4 families: adult-male, adult-female, juvenile, infant.
    const specs = [[18, 'male', -1.2], [16, 'female', -0.4], [7, 'male', 0.4], [2, 'female', 1.2]];
    const staticIds = [...stage.roles.forage, ...stage.roles.rest].slice(0, 4);
    const heroIds = [];
    for (let i = 0; i < 4; i++) {
      const c = stage.world.chimps.find(ch => ch.id === staticIds[i]);
      c.age = specs[i][0];
      c.sex = specs[i][1];
      c.stage = c.age < 5 ? 'infant' : c.age < 9 ? 'juvenile' : 'adult';
      c.position[0] = specs[i][2];
      c.position[1] = 0;
      c.position[2] = -3.2;
      heroIds.push(c.id);
    }

    stage.layer.c3Binder.requestAllFamilies();
    for (let i = 0; i < 160; i++) { mgr.pump(16); await new Promise(r => setTimeout(r, 1)); }
    stage.layer.c3Binder.promoteAll(false);
    stage.layer.c3Binder.step(V2_TIER_DISSOLVE_S);

    const rawUpdate = stage.layer.update;
    stage.layer.update = (f) => { stage.layer.collectSupports(f); rawUpdate(f); };
    const stepWithHero = (i, shift) => {
      stage.frame.heroHint = heroIds[(i >> shift) & 3];
      stage.step(1 / 60);
    };

    // Warm up C3 4-family switching + F0..F6 FACS until TurboFan settles (fast switching every 4 frames).
    for (let i = 0; i < 4000; i++) stepWithHero(i, 2);
    const swapsBefore = stage.layer.debug.hero.swaps;
    const hasBindings = !!stage.layer.heroBindings();

    const gcs = [];
    const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) gcs.push(e.startTime); });
    obs.observe({ entryTypes: ['gc'] });

    collect(); collect();
    const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
    const before = newSpace(), t0 = performance.now();
    for (let i = 0; i < 10000; i++) stepWithHero(i, 4);
    const t1 = performance.now(), after = newSpace();
    await new Promise(r => setTimeout(r, 40));
    obs.disconnect();

    const during = gcs.filter(t => t >= t0 && t <= t1);
    const swapsDelta = stage.layer.debug.hero.swaps - swapsBefore;
    process.stdout.write(JSON.stringify({
      gc: during.length,
      newSpaceGrowth: Math.max(0, after - before - overhead),
      swapsDelta,
      hasBindings,
    }) + '\\n');
    stage.dispose();
    mgr.dispose();
  `;
  const r = spawnSync(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 180_000,
  });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
    gc: number; newSpaceGrowth: number; swapsDelta: number; hasBindings: boolean;
  };
  assert.equal(out.hasBindings, true, 'C3 v2 hero bindings active during GP-1 probe');
  assert.ok(out.swapsDelta >= 100, `active 4-family C3 hero swaps occurred during measured window (swapsDelta=${out.swapsDelta})`);
  assert.equal(out.gc, 0, `expected 0 GC collections in 10,000 C3 hero-switching frames, got ${out.gc}`);
  assert.ok(out.newSpaceGrowth <= 65_536, `expected <= 65,536 B new-space growth in 10,000 C3 frames, got ${out.newSpaceGrowth} B`);
});
