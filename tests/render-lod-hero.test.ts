// Wave C1, the hero orbit fix: one animal in the world is drawn with the hero mesh, and the hero carries no full-body
// shell layers. The rules are tested alone (pickHero, selectLod, packShells, heroLevelHeld) and then on the layer itself,
// headless, with the committed hero asset: a close group never draws two hero meshes, and an orbit on one animal
// submits the hero's triangles and nothing on top of them (GP-5, per focal animal).
//
// GP-5 has a second limit, per shot: with the hero on screen everything the layer submits stays inside
// HERO_SHOT_TRIANGLE_BUDGET. The named shot (hero-orbit) frames a party of four, so it is pinned here as four animals:
// bodies are never dropped, the focal animal's partner keeps the shell layers that fit, and the other neighbours share
// what is left, all alike.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type * as THREE from 'three';
import {
  HERO_ENTER_PX, HERO_EXIT_PX, HERO_SHOT_TRIANGLE_BUDGET, HERO_STEAL, HERO_STEAL_S, HERO_TRIANGLE_BUDGET, LOD_FADE,
  advanceLod, createHeroPick, heroLevelHeld, packShells, pickHero, selectLod, shellBuffer, shellLayersWanted, shellRank,
} from '../src/render/creatures';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { BUILTIN_MANIFEST, LEGACY_HERO_FILE, createArtAssetManager, startAssets, type AssetEntry, type AssetIO } from '../src/render/assets';
import { assetUrls } from '../src/render/assets/urls.generated';
import { createStage, type Stage } from './helpers/creature-stage';

// The layer asks for the sculpted hero as soon as it is built. Serve the committed file to it.
const HERO_GLB = readFileSync(new URL('../public/models/chimp-hero-adult.glb', import.meta.url));
const realFetch = globalThis.fetch;
let directFetches = 0;
globalThis.fetch = (async (input: unknown, init?: unknown) => {
  const url = String(input);
  if (url.endsWith('models/chimp-hero-adult.glb')) { directFetches++; return new Response(new Uint8Array(HERO_GLB), { status: 200 }); }
  return realFetch(input as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1]);
}) as typeof fetch;

type Candidate = { id: number; visible: boolean; px: number; lod: number };
const animal = (id: number, px: number, lod = 0, visible = true): Candidate => ({ id, visible, px, lod });

test('the published thresholds are the ones the level rule uses', () => {
  assert.deepEqual([HERO_ENTER_PX, HERO_EXIT_PX, HERO_STEAL, HERO_STEAL_S], [420, 380, 1.25, 0.5]);
  assert.equal(selectLod(HERO_ENTER_PX + 1, 0, 15), 3);
  assert.equal(selectLod(HERO_ENTER_PX, 0, 15), 0, 'entry is above the threshold, not at it');
  assert.equal(selectLod(HERO_EXIT_PX, 3, 15), 3, 'a hero keeps the level down to the exit size');
  assert.equal(selectLod(HERO_EXIT_PX - 1, 3, 15), 0);
});

test('selectLod: the fourth argument caps an animal at level 0 and changes nothing else', () => {
  let capped = 0;
  for (const ready of [0, 1, 2, 3, 9, 11, 15]) {
    for (let previous = 0; previous < 4; previous++) {
      for (let px = 0; px <= 900; px += 2.5) {
        const before = selectLod(px, previous, ready), allowed = selectLod(px, previous, ready, true), held = selectLod(px, previous, ready, false);
        assert.equal(allowed, before, `allowHero true is the three-argument rule (px ${px}, from ${previous}, ready ${ready})`);
        assert.equal(held, before === 3 ? 0 : before, `allowHero false only turns the hero level into level 0 (px ${px}, from ${previous}, ready ${ready})`);
        if (before === 3) capped++;
      }
    }
  }
  assert.ok(capped > 500, `the sweep reaches the hero level (${capped} cases)`);
});

test('pickHero: followed animal, then selected animal, then the largest on screen', () => {
  const crowd = [animal(7, 500), animal(3, 640), animal(9, 640), animal(4, 450)];
  assert.equal(pickHero(createHeroPick(), [], -1, -1, 1 / 60), -1, 'nothing on screen, no hero');
  assert.equal(pickHero(createHeroPick(), crowd, -1, -1, 1 / 60), 3, 'the largest, and the lower id on a tie');
  assert.equal(pickHero(createHeroPick(), crowd, -1, 4, 1 / 60), 4, 'the selected animal before a larger neighbour');
  assert.equal(pickHero(createHeroPick(), crowd, 7, 4, 1 / 60), 7, 'the followed animal before the selected one');
  assert.equal(pickHero(createHeroPick(), crowd, 99, 98, 1 / 60), 3, 'ids that are not on screen are ignored');
  assert.equal(pickHero(createHeroPick(), [animal(1, 900, 0, false), animal(2, 200)], 1, 1, 1 / 60), 2, 'an animal out of view never holds the role');
});

test('pickHero: a followed or selected animal too small for the hero level leaves it to a large neighbour', () => {
  const state = createHeroPick();
  const followed = animal(1, 300), neighbour = animal(2, 600);
  assert.equal(pickHero(state, [followed, neighbour], 1, 1, 1 / 60), 2);
  followed.px = HERO_ENTER_PX + 1;
  assert.equal(pickHero(state, [followed, neighbour], 1, -1, 1 / 60), 1, 'once it is large enough it takes the role at once');
  // It holds the level now; it keeps the role through its own hysteresis band and loses it below.
  followed.lod = 3; followed.px = HERO_EXIT_PX;
  assert.equal(pickHero(state, [followed, neighbour], 1, -1, 1 / 60), 1);
  followed.px = HERO_EXIT_PX - 1;
  assert.equal(pickHero(state, [followed, neighbour], 1, -1, 1 / 60), 2);
  // A holder inside the band that never reached the level is not using it and does not block the neighbour.
  const waiting = createHeroPick(); waiting.id = 1;
  assert.equal(pickHero(waiting, [animal(1, 400, 0), animal(2, 600)], 1, -1, 1 / 60), 2);
});

test('pickHero: a rival takes the role only after HERO_STEAL times the size for HERO_STEAL_S seconds', () => {
  const dt = 1 / 60, state = createHeroPick();
  const hero = animal(1, 500, 3), rival = animal(2, 500), other = animal(3, 500);
  const all = [hero, rival, other];
  assert.equal(pickHero(state, all, -1, -1, dt), 1);
  // Just under the factor: never.
  rival.px = HERO_STEAL * hero.px - 1;
  for (let f = 0; f < 240; f++) assert.equal(pickHero(state, all, -1, -1, dt), 1, `frame ${f}: under the factor the hero stays`);
  // At the factor: after half a second, not before.
  rival.px = HERO_STEAL * hero.px;
  let frames = 0;
  while (pickHero(state, all, -1, -1, dt) === 1) { frames++; assert.ok(frames < 120, 'the rival takes over'); }
  assert.ok(Math.abs(frames * dt - HERO_STEAL_S) <= dt + 1e-9, `taken after ${(frames * dt).toFixed(3)} s`);
  assert.equal(state.id, 2);
  // An interrupted challenge starts again from zero, and so does a change of rival.
  const again = createHeroPick(); again.id = 1;
  for (let f = 0; f < 20; f++) pickHero(again, all, -1, -1, dt);
  assert.equal(again.rival, 2); assert.ok(again.rivalT > 0.3);
  rival.px = 500;
  pickHero(again, all, -1, -1, dt);
  assert.deepEqual([again.id, again.rival, again.rivalT], [1, -1, 0], 'the challenge lapses when the rival shrinks');
  rival.px = 700;
  for (let f = 0; f < 20; f++) pickHero(again, all, -1, -1, dt);
  other.px = 800;
  pickHero(again, all, -1, -1, dt);
  assert.equal(again.rival, 3, 'a larger rival replaces the first');
  assert.ok(again.rivalT <= dt + 1e-12, 'and starts its own half second');
  assert.equal(again.id, 1);
});

test('heroLevelHeld: true while another animal is drawn with the hero mesh', () => {
  const settled = { id: 1, visible: true, lod: 3, lodFrom: 3, lodT: LOD_FADE };
  const leaving = { id: 2, visible: true, lod: 0, lodFrom: 3, lodT: 0.1 };
  const left = { id: 3, visible: true, lod: 0, lodFrom: 3, lodT: LOD_FADE };
  assert.equal(heroLevelHeld([settled], 1), false, 'the hero itself does not block');
  assert.equal(heroLevelHeld([settled], 2), true);
  assert.equal(heroLevelHeld([leaving], 9), true, 'an animal part way out of the level still draws it');
  assert.equal(heroLevelHeld([left], 9), false);
  assert.equal(heroLevelHeld([{ ...settled, visible: false }], 9), false, 'out of view nothing is drawn');
});

test('packShells: without hero shells the hero level packs no body layers, and level 0 packs them as before', () => {
  type ShellAnimal = Parameters<typeof packShells>[0];
  const state = (lod: number, lodFrom = lod, lodT = LOD_FADE): ShellAnimal => ({ lod, lodFrom, lodT, hadTips: false, drainTips: false, slot: 5, visible: true, fade: 0, carry: 0, px: 600 });
  const pack = (a: ShellAnimal, k: number, heroShells?: boolean) => {
    const fine = shellBuffer(), mid = shellBuffer();
    if (heroShells === undefined) packShells(a, fine, mid, k, 'high', true); else packShells(a, fine, mid, k, 'high', true, heroShells);
    return { n: fine.count, sign: fine.count ? fine.fades[0] : NaN, mid: mid.count };
  };
  assert.deepEqual(pack(state(3), 0), { n: 3, sign: 0, mid: 0 }, 'six arguments: the hero keeps its three layers (the rule before wave C1)');
  assert.deepEqual(pack(state(3), 0, true), { n: 3, sign: 0, mid: 0 }, 'heroShells true is the same');
  assert.deepEqual(pack(state(3), 0, false), { n: 0, sign: NaN, mid: 0 }, 'heroShells false: none on a settled hero');
  assert.deepEqual(pack(state(0), 0, false), { n: 3, sign: 0, mid: 0 }, 'level 0 keeps its three layers');
  // Into the hero level the layers leave with the level-0 body, out of it they return with it.
  assert.deepEqual(pack(state(3, 0, 0.125), 0.5, false), { n: 3, sign: 0.5, mid: 0 }, 'entering: the layers fade out with the old body');
  assert.deepEqual(pack(state(0, 3, 0.125), 0.5, false), { n: 3, sign: -0.5, mid: 0 }, 'leaving: the layers fade in with the new body');
  assert.deepEqual(pack(state(3, 0, 0.125), 0.5, true), { n: 3, sign: 0, mid: 0 }, 'with hero shells both ends carry them, so they do not fade');
  const medium = shellBuffer();
  packShells(state(0), medium, shellBuffer(), 0, 'medium', true, false);
  assert.equal(medium.count, 1, 'one layer on the middle quality tier');
});

test('packShells: a grant caps the layers, and a cut thins them out with the dither of a mesh that leaves', () => {
  type ShellAnimal = Parameters<typeof packShells>[0];
  const state = (lod: number, lodFrom = lod, patch: Partial<ShellAnimal> = {}): ShellAnimal => ({ lod, lodFrom, lodT: LOD_FADE, hadTips: false, drainTips: false, slot: 5, visible: true, fade: 0, carry: 0, px: 600, ...patch });
  const pack = (a: ShellAnimal, k: number, layers?: number, cut?: number, q: 'high' | 'medium' = 'high') => {
    const fine = shellBuffer();
    packShells(a, fine, shellBuffer(), k, q, true, false, layers, cut);
    return { n: fine.count, depth: [...fine.depth.subarray(0, fine.count)].map(d => +d.toFixed(3)), sign: fine.count ? +fine.fades[0].toFixed(3) : NaN };
  };
  assert.deepEqual(pack(state(0), 0), { n: 3, depth: [0.333, 0.667, 1], sign: 0 }, 'no grant given: all three, as before');
  assert.deepEqual(pack(state(0), 0, 3, 0), { n: 3, depth: [0.333, 0.667, 1], sign: 0 });
  assert.deepEqual(pack(state(0), 0, 1), { n: 1, depth: [1], sign: 0 }, 'a grant of one is the middle tier\'s single layer');
  assert.deepEqual(pack(state(0), 0, 2), { n: 2, depth: [0.5, 1], sign: 0 });
  assert.deepEqual(pack(state(0), 0, 0), { n: 0, depth: [], sign: NaN }, 'a grant of none');
  assert.deepEqual(pack(state(0), 0, 3, 0, 'medium'), { n: 1, depth: [1], sign: 0 }, 'never more than the quality tier draws');
  // The cut: coverage 1 - cut with the outgoing dither (a positive weight keeps the pixels under it), none at 1.
  assert.deepEqual(pack(state(0), 0, 3, 0.25), { n: 3, depth: [0.333, 0.667, 1], sign: 0.75 });
  assert.deepEqual(pack(state(0), 0, 3, 0.999), { n: 3, depth: [0.333, 0.667, 1], sign: 0.001 });
  assert.deepEqual(pack(state(0), 0, 3, 1), { n: 0, depth: [], sign: NaN });
  // An animal that is changing level itself keeps that change's own weights.
  assert.deepEqual(pack(state(0, 1), 0.5, 3, 0.25).sign, -0.5);

  // What an animal asks for, which the grant is taken from.
  assert.equal(shellLayersWanted(state(0), 0, 'high', false), 3);
  assert.equal(shellLayersWanted(state(0), 0, 'medium', false), 1);
  assert.equal(shellLayersWanted(state(0), 0, 'low', false), 0);
  assert.equal(shellLayersWanted(state(3), 0, 'high', false), 0, 'a settled hero asks for none');
  assert.equal(shellLayersWanted(state(3), 0, 'high', true), 3, 'unless the rule before the wave is switched back on');
  assert.equal(shellLayersWanted(state(3, 0), 0.5, 'high', false), 3, 'entering the hero level, the level-0 layers are still leaving');
  assert.equal(shellLayersWanted(state(1), 0, 'high', false), 0);
  assert.equal(shellLayersWanted(state(0, 0, { visible: false }), 0, 'high', false), 0);
  assert.equal(shellLayersWanted(state(0, 0, { carry: 1 }), 0, 'high', false), 0);
  assert.equal(shellLayersWanted(state(0, 0, { fade: 0.5 }), 0, 'high', false), 0);
});

test('shellRank: the focal animal, then whoever is paired with it, then everyone else', () => {
  const a = (id: number, partnerId = -1) => ({ id, partnerId });
  // Hero 1 (paired with 2), selected animal 5 (paired with 6).
  const rank = (who: { id: number; partnerId: number }) => shellRank(who, 1, 5, 2, 6);
  assert.equal(rank(a(1, 2)), 0, 'the hero');
  assert.equal(rank(a(5, 6)), 0, 'the selected animal, when it is not the hero');
  assert.equal(rank(a(2, 1)), 1, 'the hero\'s partner');
  assert.equal(rank(a(6)), 1, 'named by the selected animal only');
  assert.equal(rank(a(7, 1)), 1, 'an animal that is acting on the hero');
  assert.equal(rank(a(8, 9)), 2, 'a pair of their own');
  assert.equal(rank(a(9)), 2);
  assert.equal(shellRank(a(3), -1, -1, -1, -1), 2, 'no focal animal: nobody is paired with it');
});

// The layer's own level rules in a loop, as update() runs them: a crowd of animals whose sizes cross each other.
test('the level rules never put two animals on the hero mesh, through any change of hero', () => {
  interface A { id: number; visible: boolean; px: number; lod: number; lodFrom: number; lodT: number; hadTips: boolean; drainTips: boolean }
  const dt = 1 / 60, ready = 15, state = createHeroPick();
  const crowd: A[] = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, visible: true, px: 0, lod: 2, lodFrom: 2, lodT: 99, hadTips: false, drainTips: false }));
  let heroFrames = 0, changes = 0, last = -1, most = 0;
  for (let f = 0; f < 3600; f++) {
    const t = f * dt;
    // Sizes swing between about 150 and 950 px on different periods; one animal leaves the view now and then.
    crowd.forEach((a, i) => { a.px = 550 + 400 * Math.sin(t * (0.35 + 0.17 * i) + i * 1.3); a.visible = !(i === 2 && Math.sin(t * 0.9) > 0.8); });
    const selected = t > 20 && t < 40 ? 4 : -1, hint = t > 30 && t < 50 ? 6 : -1;
    const hero = pickHero(state, crowd, hint, selected, dt), free = !heroLevelHeld(crowd, hero);
    if (hero !== last) { changes++; last = hero; }
    let drawn = 0, wanting = 0;
    for (const a of crowd) {
      if (!a.visible) { if (a.lod === 3) { a.lod = a.lodFrom = 0; a.lodT = LOD_FADE; } else if (a.lodFrom === 3) a.lodT = LOD_FADE; continue; }
      if (a.px > HERO_ENTER_PX) wanting++;
      const k = advanceLod(a, selectLod(a.px, a.lod, ready, a.id === hero && (free || a.lod === 3)), dt, true);
      if (a.lod === 3 || (k > 0 && a.lodFrom === 3)) drawn++;
    }
    most = Math.max(most, wanting);
    assert.ok(drawn <= 1, `frame ${f}: ${drawn} animals drawn with the hero mesh`);
    if (drawn) heroFrames++;
  }
  assert.ok(most >= 4, `several animals were large enough at once (${most})`);
  assert.ok(changes >= 8, `the role changed hands (${changes} times)`);
  assert.ok(heroFrames > 2400, `a hero was drawn most of the time (${heroFrames} of 3600 frames)`);
});

// ---- the layer itself ----

const BODY_MESHES = ['chimps-lod0', 'chimps-lod1', 'chimps-lod2', 'chimps-lod3', 'chimps-lod3-asset'], SHELL_MESHES = ['chimps-shells', 'chimps-shells-lod1'];
function meshes(stage: Stage, names: string[]) {
  const out: THREE.InstancedMesh[] = [];
  stage.scene.traverse(o => { if (names.includes(o.name)) out.push(o as THREE.InstancedMesh); });
  return out;
}
const trianglesOf = (m: THREE.InstancedMesh) => m.count * (m.geometry.index!.count / 3);
/** Triangles the colour pass is given for chimpanzee bodies and their shell layers this frame. */
function colourTriangles(stage: Stage) {
  let body = 0, shell = 0;
  for (const m of meshes(stage, BODY_MESHES)) body += trianglesOf(m);
  for (const m of meshes(stage, SHELL_MESHES)) shell += trianglesOf(m);
  return { body, shell, total: body + shell };
}
/** Slots drawn with a hero mesh this frame (either surface, both ends of a change). */
function heroSlots(stage: Stage) {
  const slots = new Set<number>();
  for (const m of meshes(stage, ['chimps-lod3', 'chimps-lod3-asset'])) {
    const a = m.geometry.getAttribute('aSlot').array;
    for (let i = 0; i < m.count; i++) slots.add(a[i]);
  }
  return slots;
}
type HeroDebug = { hero: { drawn: string; asset: string; id: number; vertices: number }; heroShells: boolean; shotBudget: number;
  triangles: { body: number; shell: number; coat: number; hero: number; withheld: number } };
const debugOf = (stage: Stage) => stage.layer.debug as unknown as HeroDebug;
async function withAssetHero(stage: Stage) {
  await stage.ready();
  for (let i = 0; i < 400 && debugOf(stage).hero.drawn !== 'asset'; i++) { stage.step(1 / 60); await new Promise(r => setTimeout(r, 10)); }
  assert.equal(debugOf(stage).hero.drawn, 'asset', `the sculpted hero is the drawn hero surface (${debugOf(stage).hero.asset})`);
}
/** Stands the camera `distance` metres from an animal's body, at chest height, looking at it along `dir` (x, z). */
function frame(stage: Stage, id: number, distance: number, dirX: number, dirZ: number) {
  const a = stage.anim(id), n = Math.hypot(dirX, dirZ), s = a.morph.size;
  stage.camera.position.set(a.bx - dirX / n * distance, a.by + 0.55 * s, a.bz - dirZ / n * distance);
  stage.camera.lookAt(a.bx, a.by + 0.45 * s, a.bz);
  stage.camera.updateMatrixWorld();
}

test('GP-5, per focal animal: an orbit on one animal draws the hero mesh alone, at most 102,000 creature colour triangles', async () => {
  const stage = createStage();
  // The shot the gate is defined on has one animal in view. A resting adult is stood well clear of the group (the
  // stage's world is a script, not the simulation), and the camera stays on the group's side of it, looking away.
  const subject = stage.roles.rest[stage.roles.rest.length - 1];
  stage.world.chimps.find(c => c.id === subject)!.position[0] = 30;
  stage.step(1 / 60);
  stage.frame.selectedId = subject;
  frame(stage, subject, 1.6, 1, 0);
  await withAssetHero(stage);
  const orbit = (frames: number, from: number) => {
    let most = 0;
    for (let f = 0; f < frames; f++) {
      const ang = (from + f) / 600 * Math.PI * 0.5;   // a slow quarter turn on the side away from the group
      frame(stage, subject, 1.6, Math.cos(ang - Math.PI / 4), Math.sin(ang - Math.PI / 4));
      stage.step(1 / 60);
      most = Math.max(most, colourTriangles(stage).total);
    }
    return most;
  };
  orbit(60, 0);
  const seen = stage.ids.filter(id => stage.anim(id).visible);
  assert.deepEqual(seen, [subject], 'the subject is the only animal in view');
  assert.ok(stage.anim(subject).px > HERO_ENTER_PX, `it is large enough for the hero level (${stage.anim(subject).px.toFixed(0)} px)`);
  assert.equal(debugOf(stage).hero.id, subject);
  assert.equal(stage.anim(subject).lod, 3);
  const now = colourTriangles(stage);
  assert.deepEqual(now, { body: 100998, shell: 0, total: 100998 }, 'the v1 hero and no shell layers');
  assert.equal(HERO_TRIANGLE_BUDGET, 102000);
  assert.ok(orbit(240, 60) <= HERO_TRIANGLE_BUDGET, 'never above the gate along the orbit');
  assert.deepEqual(debugOf(stage).triangles, { body: 100998, shell: 0, coat: 0, hero: 100998, withheld: 0 }, 'the layer reports the same counts');

  // The switch that restores the rule before the wave: three shell layers of the level-0 body over the hero.
  debugOf(stage).heroShells = true;
  orbit(30, 300);
  assert.deepEqual(colourTriangles(stage), { body: 100998, shell: 3 * 25276, total: 176826 }, 'before the fix the same shot drew 176,826');
  debugOf(stage).heroShells = false;
  orbit(30, 330);
  assert.equal(colourTriangles(stage).total, 100998);
  stage.dispose();
});

const LOD0 = 25276, HERO = 100998;
const FADE_FRAMES = Math.ceil(LOD_FADE * 60) + 2;
/** Puts an animal of the scripted world somewhere else. */
function place(stage: Stage, id: number, x: number, z: number) {
  const c = stage.world.chimps.find(c => c.id === id)!;
  c.position[0] = x; c.position[2] = z;
}
const adultsAtRest = (stage: Stage) => stage.roles.rest.filter(id => stage.world.chimps.find(c => c.id === id)!.age >= 15);
const inView = (stage: Stage) => stage.ids.filter(id => stage.anim(id).visible);

test('GP-5, per shot: hero-orbit as a party of four stays inside the shot budget, by its neighbours\' shell layers alone', async () => {
  assert.equal(HERO_SHOT_TRIANGLE_BUDGET, 204000);
  const stage = createStage(), debug = debugOf(stage);
  // The shot the probe times (seed 48, tick 840): the selected animal at 1.6 m with three neighbours around it, all
  // four large enough for the hero level. Pinned here with four resting adults stood clear of the rest of the stage.
  const [subject, ...neighbours] = adultsAtRest(stage).slice(0, 4);
  place(stage, subject, 30, 0); place(stage, neighbours[0], 30.2, -1); place(stage, neighbours[1], 31.1, 0.15); place(stage, neighbours[2], 30.3, 1);
  stage.step(1 / 60);
  stage.frame.selectedId = subject;
  frame(stage, subject, 1.6, 1, 0);
  await withAssetHero(stage);
  const hold = (frames: number, check?: (f: number) => void) => {
    for (let f = 0; f < frames; f++) {
      const ang = 0.4 * Math.sin(f / 90);   // the orbit swings a little: every neighbour stays in the picture
      frame(stage, subject, 1.6, Math.cos(ang), Math.sin(ang));
      stage.step(1 / 60);
      check?.(f);
    }
  };
  hold(60);
  assert.deepEqual(inView(stage).sort((a, b) => a - b), [subject, ...neighbours].sort((a, b) => a - b), 'four animals in view, and no fifth');
  for (const id of inView(stage)) assert.ok(stage.anim(id).px > HERO_ENTER_PX, `animal ${id} is large enough for the hero level (${stage.anim(id).px.toFixed(0)} px)`);
  assert.deepEqual([subject, ...neighbours].map(id => stage.anim(id).lod), [3, 0, 0, 0], 'one hero, three level-0 neighbours');

  // High: the bodies, and none of the nine layers the neighbours ask for.
  assert.deepEqual(colourTriangles(stage), { body: HERO + 3 * LOD0, shell: 0, total: 176826 });
  assert.deepEqual(debug.triangles, { body: 176826, shell: 0, coat: 0, hero: HERO, withheld: 9 * LOD0 }, 'bodies and shells reported apart, with what was held back');
  assert.ok(debug.triangles.hero <= HERO_TRIANGLE_BUDGET, 'the per-animal limit holds inside the shot');
  hold(240, f => {
    const now = colourTriangles(stage);
    assert.ok(now.total <= HERO_SHOT_TRIANGLE_BUDGET, `frame ${f}: ${now.total} triangles`);
    assert.equal(now.body, 176826, `frame ${f}: every body is drawn (${inView(stage).length} animals)`);
  });

  // Without the budget the same shot is what the audit traced: nine layers on High, three on Smooth's middle tier.
  debug.shotBudget = Infinity;
  hold(1);
  assert.ok(colourTriangles(stage).shell > 0, 'the layers come back');
  assert.ok(meshes(stage, ['chimps-shells'])[0].geometry.getAttribute('aLodFade').array[0] > 0, 'thin at first, not at once');
  hold(FADE_FRAMES);
  assert.deepEqual(colourTriangles(stage), { body: 176826, shell: 9 * LOD0, total: 404310 });
  assert.deepEqual(debug.triangles, { body: 176826, shell: 227484, coat: 0, hero: HERO, withheld: 0 });
  stage.frame.quality = 'medium';
  hold(2);
  assert.equal(colourTriangles(stage).total, 252654);
  // Back under the budget: the layers thin out over a level change's length, then they are gone, on both tiers.
  debug.shotBudget = HERO_SHOT_TRIANGLE_BUDGET;
  hold(1);
  assert.equal(colourTriangles(stage).shell, 3 * LOD0, 'still drawn on the frame the budget takes hold');
  const fade = meshes(stage, ['chimps-shells'])[0].geometry.getAttribute('aLodFade').array[0];
  assert.ok(fade > 0 && fade < 1, `at a part of their coverage (${fade})`);
  hold(FADE_FRAMES);
  assert.deepEqual(colourTriangles(stage), { body: 176826, shell: 0, total: 176826 }, 'Smooth');
  stage.frame.quality = 'high';
  hold(FADE_FRAMES);
  assert.deepEqual(colourTriangles(stage), { body: 176826, shell: 0, total: 176826 }, 'High');

  // More neighbours than the budget has room for: every one of them is still drawn. Only shell layers are budgeted.
  const more = adultsAtRest(stage).slice(4, 6);
  place(stage, more[0], 31.0, -0.9); place(stage, more[1], 31.2, 1.0);
  hold(FADE_FRAMES + 30);
  assert.equal(inView(stage).length, 6);
  assert.deepEqual(colourTriangles(stage), { body: HERO + 5 * LOD0, shell: 0, total: 227378 }, 'over the budget by its bodies: none is hidden');
  assert.ok(colourTriangles(stage).total > HERO_SHOT_TRIANGLE_BUDGET);
  stage.dispose();
});

test('GP-5, per shot: the focal animal\'s partner keeps its shell layers, as many as the budget has room for', async () => {
  const stage = createStage(), debug = debugOf(stage);
  // A grooming pair, the groomer selected, stood clear of the rest of the stage: one hero and its level-0 partner
  // (the locked pair-groom shot's composition).
  const groomer = stage.roles.groom[0], partner = stage.roles.groomee[0];
  place(stage, groomer, 30, 0); place(stage, partner, 30.9, 0.3);
  stage.step(1 / 60);
  stage.frame.selectedId = groomer;
  const look = () => {
    const a = stage.anim(groomer), b = stage.anim(partner);
    const mx = (a.bx + b.bx) / 2, mz = (a.bz + b.bz) / 2, s = a.morph.size;
    stage.camera.position.set(mx, a.by + 0.6 * s, mz + 1.25);
    stage.camera.lookAt(mx, a.by + 0.4 * s, mz);
    stage.camera.updateMatrixWorld();
  };
  const hold = (frames: number) => { for (let f = 0; f < frames; f++) { look(); stage.step(1 / 60); } };
  const sizes = () => inView(stage).map(id => `${id}: ${stage.anim(id).px.toFixed(0)} px`).join(', ');
  look();
  await withAssetHero(stage);
  hold(60);
  assert.deepEqual(inView(stage).sort((a, b) => a - b), [groomer, partner].sort((a, b) => a - b), `the pair alone (${sizes()})`);
  assert.deepEqual([stage.anim(groomer).lod, stage.anim(partner).lod], [3, 0]);
  assert.equal(stage.anim(partner).partnerId, groomer, 'the layer has them as a pair');
  assert.deepEqual(colourTriangles(stage), { body: HERO + LOD0, shell: 3 * LOD0, total: 202102 }, 'all three of the partner\'s layers');
  assert.deepEqual(debug.triangles, { body: 126274, shell: 75828, coat: 0, hero: HERO, withheld: 0 }, 'nothing is held back from the pair');
  assert.ok(colourTriangles(stage).total <= HERO_SHOT_TRIANGLE_BUDGET);
  assert.equal(meshes(stage, ['chimps-shells'])[0].geometry.getAttribute('aLodFade').array[0], 0, 'at full coverage');

  // Two more adults sit down behind them. Their bodies take room: the partner keeps the layer that still fits and the
  // newcomers, with nothing left to share, draw none.
  const [left, right] = adultsAtRest(stage);
  place(stage, left, 29.9, -1.1); place(stage, right, 31.0, -1.0);
  hold(FADE_FRAMES + 30);
  assert.equal(inView(stage).length, 4, `four in view (${sizes()})`);
  assert.deepEqual([left, right].map(id => stage.anim(id).lod), [0, 0], sizes());
  assert.deepEqual(colourTriangles(stage), { body: HERO + 3 * LOD0, shell: LOD0, total: 202102 });
  assert.deepEqual(debug.triangles, { body: 176826, shell: LOD0, coat: 0, hero: HERO, withheld: 8 * LOD0 });
  const shells = meshes(stage, ['chimps-shells'])[0];
  assert.equal(shells.count, 1);
  assert.equal(shells.geometry.getAttribute('aSlot').array[0], stage.anim(partner).slot, 'the one layer is the partner\'s');
  assert.ok(colourTriangles(stage).total <= HERO_SHOT_TRIANGLE_BUDGET);
  stage.dispose();
});

test('GP-5, per shot: neighbours that are not the focal animal\'s partner share what is left, all alike', async () => {
  const stage = createStage(), debug = debugOf(stage);
  const [subject, one, two] = adultsAtRest(stage);
  place(stage, subject, 30, 0); place(stage, one, 30.2, -1);
  stage.step(1 / 60);
  stage.frame.selectedId = subject;
  const hold = (frames: number) => { for (let f = 0; f < frames; f++) { frame(stage, subject, 1.6, 1, 0); stage.step(1 / 60); } };
  hold(1);
  await withAssetHero(stage);
  hold(60);
  // One neighbour: its three layers fit beside the hero, so it keeps them, partner or not.
  assert.equal(inView(stage).length, 2);
  assert.equal(stage.anim(one).partnerId, -1, 'not a pair');
  assert.deepEqual(colourTriangles(stage), { body: HERO + LOD0, shell: 3 * LOD0, total: 202102 });
  assert.equal(debug.triangles.withheld, 0);
  // Two: one layer each fits, three each do not.
  place(stage, two, 30.3, 1);
  hold(FADE_FRAMES + 30);
  assert.equal(inView(stage).length, 3);
  assert.deepEqual(colourTriangles(stage), { body: HERO + 2 * LOD0, shell: 2 * LOD0, total: 202102 });
  assert.deepEqual(debug.triangles, { body: 151550, shell: 2 * LOD0, coat: 0, hero: HERO, withheld: 4 * LOD0 });
  const shells = meshes(stage, ['chimps-shells'])[0], slots = [...shells.geometry.getAttribute('aSlot').array.slice(0, shells.count)].sort((a, b) => a - b);
  assert.deepEqual(slots, [stage.anim(one).slot, stage.anim(two).slot].sort((a, b) => a - b), 'one layer on each of them');
  assert.ok(colourTriangles(stage).total <= HERO_SHOT_TRIANGLE_BUDGET);
  stage.dispose();
});

test('a close group draws one hero mesh: the selected animal, then whoever the selection moves to', async () => {
  const stage = createStage();
  stage.step(1 / 60);
  const groomer = stage.roles.groom[0], partner = stage.roles.groomee[0];
  stage.frame.selectedId = groomer;
  // Close on the grooming pair at the front of the stage: both fill the view.
  const look = () => {
    const a = stage.anim(groomer), b = stage.anim(partner);
    const mx = (a.bx + b.bx) / 2, mz = (a.bz + b.bz) / 2, s = a.morph.size;
    stage.camera.position.set(mx, a.by + 0.6 * s, mz + 1.25);
    stage.camera.lookAt(mx, a.by + 0.4 * s, mz);
    stage.camera.updateMatrixWorld();
  };
  look();
  await withAssetHero(stage);
  let frames = 0, both = 0;
  const run = (n: number) => {
    for (let f = 0; f < n; f++) {
      look(); stage.step(1 / 60); frames++;
      const slots = heroSlots(stage);
      assert.ok(slots.size <= 1, `frame ${frames}: ${slots.size} animals drawn with the hero mesh`);
      if (stage.anim(groomer).px > HERO_ENTER_PX && stage.anim(partner).px > HERO_ENTER_PX) both++;
    }
  };
  run(60);
  assert.ok(both > 30, `both animals are large enough for the hero level (${stage.anim(groomer).px.toFixed(0)} and ${stage.anim(partner).px.toFixed(0)} px)`);
  assert.equal(debugOf(stage).hero.id, groomer);
  assert.deepEqual([stage.anim(groomer).lod, stage.anim(partner).lod], [3, 0], 'the selected animal is the hero, its partner stays on level 0');
  // The selection moves to the partner: the first hero leaves the level before the second enters it.
  stage.frame.selectedId = partner;
  run(1);
  assert.equal(debugOf(stage).hero.id, partner);
  assert.equal(stage.anim(partner).lod, 0, 'the new hero waits while the old one still draws the hero mesh');
  run(Math.ceil(2 * LOD_FADE * 60) + 4);
  assert.deepEqual([stage.anim(groomer).lod, stage.anim(partner).lod], [0, 3]);
  // The followed animal comes before the selected one.
  stage.frame.heroHint = groomer;
  run(Math.ceil(2 * LOD_FADE * 60) + 4);
  assert.deepEqual([stage.anim(groomer).lod, stage.anim(partner).lod], [3, 0]);
  // No selection and nothing followed: the larger of the two keeps it, without trading back and forth.
  stage.frame.heroHint = -1; stage.frame.selectedId = null;
  const before = (stage.layer.debug as unknown as { lodSwitches: number }).lodSwitches;
  run(180);
  assert.ok((stage.layer.debug as unknown as { lodSwitches: number }).lodSwitches - before <= 2, 'the hero level is not traded back and forth');
  stage.dispose();
});

// With an asset manager in its context the layer asks the manager for the close-up model and fetches nothing itself.
const adultEntry: AssetEntry = {
  id: 'chimp/adult-male/lod3', kind: 'glb', tier: 2, bytes: 326000, group: 'chimp/adult-male', owner: 'char',
  file: 'models/chimp/male-lod3.6db6770a1d6838ea.glb', sha256: '6db6770a1d6838ea25b9b78127314de9c5b8df6882284c8fe1ce602d20f78936',
};
function diskAssets(entries: readonly AssetEntry[] = BUILTIN_MANIFEST.entries, missingGroom = false) {
  const loads: string[] = [];
  const io: AssetIO = {
    now: () => performance.now(),
    async load(url) {
      loads.push(url);
      if (url.endsWith(adultEntry.file)) return new Uint8Array(readFileSync(new URL(`../public/${adultEntry.file}`, import.meta.url))).buffer;
      if (!url.endsWith(LEGACY_HERO_FILE)) throw new Error('HTTP 404');
      return HERO_GLB.buffer.slice(HERO_GLB.byteOffset, HERO_GLB.byteOffset + HERO_GLB.byteLength) as ArrayBuffer;
    },
    async decode(_kind, bytes) {
      const model = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(bytes, '');
      if (missingGroom) model.scene.getObjectByName('groom')?.removeFromParent();
      return Object.assign(model, { byteLength: bytes.byteLength });
    },
    gpuBytes: () => 0, upload() {}, discard() {},
  };
  return { loads, assets: createArtAssetManager(null, {}, { bc: false, etc2: true, astc: true }, null, { io, builtin: { ...BUILTIN_MANIFEST, entries }, root: '/' }) };
}
async function settle(stage: Stage, assets: { pump(ms: number): void }, frames: number) {
  for (let i = 0; i < frames; i++) { assets.pump(1); stage.step(1 / 60); await new Promise(r => setTimeout(r, 5)); }
}

test('the layer draws the procedural hero until the asset manager has started, then the manifest model', async () => {
  const { assets, loads } = diskAssets(), before = directFetches;
  const stage = createStage({ assets });
  await stage.ready();
  await settle(stage, assets, 40);
  assert.equal(debugOf(stage).hero.drawn, 'procedural', 'no art before the manager is started');
  assert.deepEqual(loads, [], 'forty frames without init load nothing');
  assert.equal(directFetches, before, 'and the layer does not fetch the file behind the manager\'s back');
  startAssets(assets);
  for (let i = 0; i < 200 && debugOf(stage).hero.drawn !== 'asset'; i++) await settle(stage, assets, 1);
  assert.equal(debugOf(stage).hero.drawn, 'asset', debugOf(stage).hero.asset);
  // The published manifest is asked for first. It is not served here, so the manager reads the built-in one.
  assert.deepEqual(loads, [assetUrls.manifest, `/${LEGACY_HERO_FILE}`], 'the published manifest, then one request, for the version 1 model');
  assert.equal(debugOf(stage).hero.vertices > 20000, true);
  assert.equal(directFetches, before);
  stage.dispose();
  assets.dispose();
});

test('a version 2 family file that cannot be had falls back to the version 1 model, and only then', async () => {
  const v2: AssetEntry = { id: 'chimp/male/lod3', kind: 'glb', tier: 1, bytes: 800000, sha256: '0'.repeat(64), file: 'assets/chimp/male-lod3.glb', owner: 'char', group: 'chimp/male' };
  const { assets, loads } = diskAssets([...BUILTIN_MANIFEST.entries, v2]);
  const stage = createStage({ assets });
  await stage.ready();
  startAssets(assets);
  for (let i = 0; i < 200 && debugOf(stage).hero.drawn !== 'asset'; i++) await settle(stage, assets, 1);
  assert.equal(debugOf(stage).hero.drawn, 'asset', debugOf(stage).hero.asset);
  assert.deepEqual(loads, [assetUrls.manifest, '/assets/chimp/male-lod3.glb', '/assets/chimp/male-lod3.glb', `/${LEGACY_HERO_FILE}`],
    'after the published manifest (not served here), the family file and its one retry come first');
  stage.dispose();
  assets.dispose();
});

test('the adult preview draws a matching body and groom with one holder, including through an LOD handoff', async t => {
  Object.assign(globalThis, { location: new URL('http://localhost/?hero=adult-male') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const { assets, loads } = diskAssets([...BUILTIN_MANIFEST.entries, adultEntry]);
  const stage = createStage({ assets, rate: 0 });
  t.after(() => { stage.dispose(); assets.dispose(); });
  await stage.ready();
  stage.step(1 / 60);
  const male = adultsAtRest(stage).find(id => stage.anim(id).chimp.sex === 'male')!;
  const female = adultsAtRest(stage).find(id => stage.anim(id).chimp.sex === 'female')!;
  stage.frame.selectedId = male;
  frame(stage, male, 1.6, 1, 0);
  startAssets(assets);
  for (let i = 0; i < 200 && debugOf(stage).hero.drawn !== 'asset'; i++) await settle(stage, assets, 1);
  assert.deepEqual(loads, [assetUrls.manifest, '/' + adultEntry.file]);
  const body = stage.scene.getObjectByName('chimps-lod3-adult') as THREE.InstancedMesh;
  const groom = stage.scene.getObjectByName('chimps-lod3-groom') as THREE.InstancedMesh;
  assert.equal(body.count, 1);
  assert.equal(groom.count, 1);
  assert.equal(body.geometry.attributes.aSlot.getX(0), stage.anim(male).slot);
  const heroTriangles = trianglesOf(body) + trianglesOf(groom);
  assert.equal(heroTriangles, 33_954, 'includes the 21,600 guard-hair triangles in the same groom draw');
  assert.equal(debugOf(stage).triangles.hero, heroTriangles);
  assert.ok(heroTriangles <= HERO_TRIANGLE_BUDGET);
  assert.equal(heroSlots(stage).size, 0);
  stage.frame.selectedId = female;
  frame(stage, female, 1.6, 1, 0);
  for (let i = 0; i < 3 * FADE_FRAMES; i++) {
    stage.step(1 / 60);
    assert.equal(body.count, groom.count);
    assert.equal(body.geometry.attributes.aSlot.getX(0), groom.geometry.attributes.aSlot.getX(0));
    assert.equal(body.geometry.attributes.aLodFade.getX(0), groom.geometry.attributes.aLodFade.getX(0));
    assert.ok(body.count + heroSlots(stage).size <= 1);
    assert.ok(debugOf(stage).triangles.hero <= HERO_TRIANGLE_BUDGET);
  }
  assert.equal(groom.count, 0);
  assert.equal(stage.anim(female).lod, 3);
});

test('the current hero stays the default and replaces a rejected adult preview', async t => {
  for (const preview of [false, true]) {
    if (preview) {
      Object.assign(globalThis, { location: new URL('http://localhost/?hero=adult-male') });
      t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
    }
    const { assets, loads } = diskAssets([...BUILTIN_MANIFEST.entries, adultEntry], preview);
    const stage = createStage({ assets });
    t.after(() => { stage.dispose(); assets.dispose(); });
    await stage.ready();
    startAssets(assets);
    for (let i = 0; i < 200 && debugOf(stage).hero.drawn !== 'asset'; i++) await settle(stage, assets, 1);
    assert.equal(loads.at(-1), '/' + LEGACY_HERO_FILE);
    assert.equal(debugOf(stage).hero.vertices, 50483);
    assert.equal(stage.scene.getObjectByName('chimps-lod3-groom'), undefined);
  }
});
