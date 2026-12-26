// A headless stage for the creature layer: a scripted world of 49 animals (walkers, mothers carrying infants,
// climbers, grooming pairs, displays, play, foragers, resters, callers) on rolling ground, from hero size on screen
// down to the coarse level, a camera, and a clock that
// steps the layer the way the app's frame loop does. The world is a plain object the stage moves itself; the
// simulation never runs, so a step allocates nothing of its own and whatever the layer allocates is the layer's.
// Modelled on src/render/creatures/harness.ts (scene mode), which is a page script and cannot be imported.
import { createHash, type Hash } from 'node:crypto';
import * as THREE from 'three';
import type { Action, CallKind, Chimp, Interaction, InteractionKind, LifeStage, Mood, Sex, Tree, Troop, World } from '../../src/types';
import { createCreatures, type Anim, type CreatureFrame, type CreatureLayer } from '../../src/render/creatures';
import { PARAM_TEXEL, ROW_TEXELS } from '../../src/render/creatures/rig';
import { IDLE } from '../../src/render/creatures/secondary';
import type { ArtAssetManager } from '../../src/render/assets';
import { installDom, stubContainer } from './dom-stub';

// The part of an animal's row that every row layout has: the 31 first bones (16 floats each), then the eight first
// parameter texels. Hashing only these makes a golden that holds across a change of the row's width.
const V1_BONE_FLOATS = 31 * 16, V1_PARAM_FLOATS = 8 * 4;

export type StageLayer = CreatureLayer & { debug: Record<string, unknown> & { anim?: (id: number) => Anim | undefined } };
export interface Stage {
  readonly world: World; readonly scene: THREE.Scene; readonly camera: THREE.PerspectiveCamera;
  readonly layer: StageLayer; readonly frame: CreatureFrame; readonly ids: readonly number[];
  /** Ids by role, for tests that follow one kind of animal. */
  readonly roles: Readonly<Record<'walk' | 'mother' | 'infant' | 'climb' | 'groom' | 'groomee' | 'display' | 'play' | 'forage' | 'rest' | 'call', number[]>>;
  /** One frame: advances the scripted world by dt real seconds at the stage's rate, then updates the layer. */
  step(dt: number): void;
  anim(id: number): Anim;
  /** The animals' rows of the skinning texture (the layer's own Float32Array). */
  rows(): Float32Array;
  /** Adds this frame's first-layout row content of every animal (bones 0..30, parameter texels 0..7) to `hash`, in id order. */
  hashRows(hash: Hash): void;
  /** Resolves when the finer body levels the layer builds on timers have arrived (levels 0, 1 and the procedural hero). */
  ready(): Promise<void>;
  dispose(): void;
}

function rollingGround(x: number, z: number): number {
  return 0.55 * Math.sin(x * 0.075) * Math.cos(z * 0.065) + 0.25 * Math.sin(x * 0.21 + z * 0.13) + 0.08 * Math.sin(x * 0.9) * Math.sin(z * 0.8);
}
const stageOf = (age: number): LifeStage => age < 5 ? 'infant' : age < 9 ? 'juvenile' : age < 15 ? 'adolescent' : age < 35 ? 'adult' : 'elder';
const rnd = (seed: number) => { const x = Math.sin(seed * 12.9898) * 43758.5453; return x - Math.floor(x); };

interface Mover { c: Chimp; cx: number; cz: number; r: number; speed: number; ang: number; vertical: boolean }
interface ChimpOpts { age: number; sex: Sex; x: number; z: number; action: Action; heading?: number; target?: number; y?: number; mood?: Mood; vocal?: CallKind | null; mother?: number; rank?: number }

export function createStage(opts: {
  rate?: number; width?: number; height?: number; assets?: ArtAssetManager;
  groundedGait?: boolean; groundHeight?: typeof rollingGround;
} = {}): Stage {
  installDom();
  const groundHeight = opts.groundHeight ?? rollingGround;
  const rate = opts.rate ?? 60, width = opts.width ?? 1440, height = opts.height ?? 900;
  const troops: Troop[] = [{ id: 0, name: 'Ngogo Central', color: '#f0a64a', emblem: 'C', center: [0, 0, 0], radius: 60, alphaId: -1, alphaSince: 0, maleHierarchy: [], femaleHierarchy: [], alphaHistory: [], adultMales: 0 }];
  const world: World = {
    seed: 1, time: 10, day: 1, hour: 10, tick: 0, size: 160,
    chimps: [], trees: [], troops, water: [], events: [], parties: [], interactions: [], calls: [], prey: [], stimuli: [],
    environment: { weather: 'clear', rain: 0, cloud: 0, wind: 0.2, humidity: 0.7, temperature: 22, lightningAt: -1, season: 'wet', dayOfYear: 100, daylight: 1, sunAltitude: 0.8, sunAzimuth: 2, moonPhase: 0.5, fruitIndex: 0.5 },
    rng: 1, nextId: 1000, births: 0, deaths: 0,
    stats: { births: 0, deaths: 0, conflicts: 0, injuries: 0, groomingBouts: 0, playBouts: 0, hunts: 0, huntSuccesses: 0, intergroupEncounters: 0, killings: 0, takeovers: 0, transfers: 0, reconciliations: 0 },
    ageRate: 1, modelPolicy: { mode: 'off', asyncGraceMinutes: 5 },
  };
  let nextId = 1, nextTree = 1, nextInteraction = 1;
  const movers: Mover[] = [];
  const roles: Stage['roles'] = { walk: [], mother: [], infant: [], climb: [], groom: [], groomee: [], display: [], play: [], forage: [], rest: [], call: [] };
  function chimp(o: ChimpOpts): Chimp {
    const id = nextId++;
    const c: Chimp = {
      id, name: `C${id}`, troopId: 0, natalTroopId: 0, sex: o.sex, age: o.age, stage: stageOf(o.age),
      position: [o.x, o.y ?? 0, o.z], heading: o.heading ?? 0, action: o.action, targetId: o.target ?? -1, actionTime: 600,
      hunger: 0.3, thirst: 0.3, energy: 0.8, social: 0.5, stress: 0.2, health: 1, rank: 0.5, elo: 1000, rankOrder: o.rank ?? 0, motherId: o.mother ?? -1, fatherId: -1,
      birthTime: 0, deathTime: null, causeOfDeath: null, skills: { climbing: 0.5, foraging: 0.5, hunting: 0.5, social: 0.5 }, bonds: {},
      personality: { boldness: 0.5, sociability: 0.5, aggression: 0.5, playfulness: 0.5 },
      appearance: { fur: rnd(id * 3.1), face: rnd(id * 5.7), build: rnd(id * 7.3), brow: rnd(id * 9.1), ears: rnd(id * 11.9) },
      memory: [], episodes: [], candidates: [], reason: '', decisionSource: 'rules', decisionVersion: 0, nextDecision: 0, controller: 'rules', awaitingDecisionSince: null,
      alive: true, pregnancy: 0, cooldown: 0, injury: 0, swelling: 0, cycleDay: -1, lactating: false, carryingMeat: 0,
      nest: null, mood: o.mood ?? 'calm', vocal: o.vocal ?? null, vocalUntil: o.vocal ? 1e9 : 0, partyId: 0, lastConflict: null, allies: [],
    };
    world.chimps.push(c);
    return c;
  }
  function tree(x: number, z: number, h = 12): Tree {
    const t: Tree = { id: nextTree++, species: 'Ficus', common: 'fig', position: [x, 0, z], height: h, canopy: 5, fruit: 0.5, maxFruit: 1 };
    world.trees.push(t);
    return t;
  }
  function interaction(kind: InteractionKind, a: Chimp, b: Chimp | null): Interaction {
    const it: Interaction = { id: nextInteraction++, kind, actorId: a.id, targetId: b?.id ?? -1, participants: b ? [a.id, b.id] : [a.id], start: world.time, end: null, position: [a.position[0], 0, a.position[2]], intensity: 0.6, troopId: 0 };
    world.interactions.push(it);
    return it;
  }
  // 49 animals in 39 places (pairs share one) on a fan in front of the camera, which stands at the origin looking down
  // -Z: two places at 4.2 m (large enough on screen for the hero level), then rings out to 32 m (the coarse level).
  const RINGS: readonly [number, number][] = [[4.2, 2], [7, 3], [10, 4], [13, 6], [17, 8], [22, 8], [32, 8]];
  const places: [number, number][] = [];
  for (const [d, n] of RINGS) for (let k = 0; k < n; k++) places.push([(k - (n - 1) / 2) * (d < 5 ? 2 : 2.4), -d]);
  const ORDER = ['walk', 'groom', 'mother', 'climb', 'display', 'play', 'walk', 'groom', 'mother', 'climb', 'display', 'forage', 'rest', 'walk', 'play',
    'groom', 'mother', 'climb', 'display', 'forage', 'call', 'rest', 'walk', 'groom', 'mother', 'climb', 'display', 'forage', 'rest', 'walk', 'forage', 'call',
    'rest', 'walk', 'forage', 'rest', 'forage', 'rest', 'rest'] as const;
  const adult = (i: number) => 16 + rnd(i * 3.3) * 22;
  ORDER.forEach((kind, i) => {
    const [x, z] = places[i];
    switch (kind) {
      case 'walk': { const c = chimp({ age: adult(i), sex: 'male', x, z, action: 'travel', heading: rnd(i) * 6, rank: 1 + roles.walk.length }); roles.walk.push(c.id); movers.push({ c, cx: x, cz: z, r: 1.2 + rnd(i) * 0.5, speed: 0.9, ang: rnd(i) * 6, vertical: false }); break; }
      case 'mother': {
        const m = chimp({ age: 20 + (i % 9), sex: 'female', x, z, action: 'travel', heading: rnd(i + 9) * 6 });
        roles.mother.push(m.id); movers.push({ c: m, cx: x, cz: z, r: 1.3, speed: 0.9, ang: rnd(i + 9) * 6, vertical: false });
        roles.infant.push(chimp({ age: 0.8 + 0.4 * roles.infant.length, sex: i % 2 ? 'male' : 'female', x, z, action: 'follow', mother: m.id }).id);
        break;
      }
      case 'climb': { const t = tree(x + 0.3, z - 0.6, 12); const c = chimp({ age: adult(i + 20), sex: 'male', x, z, action: 'climb', target: t.id, y: 2.5 }); roles.climb.push(c.id); movers.push({ c, cx: x, cz: z, r: 0, speed: 0.6, ang: rnd(i + 20) * 3, vertical: true }); break; }
      case 'groom': {
        const b = chimp({ age: adult(i + 30), sex: 'female', x: x + 0.9, z: z + 0.3, action: 'rest' }), a = chimp({ age: adult(i + 40), sex: 'male', x, z, action: 'groom', target: b.id });
        interaction('groom', a, b); roles.groom.push(a.id); roles.groomee.push(b.id);
        break;
      }
      case 'display': { const c = chimp({ age: adult(i + 50), sex: 'male', x, z, action: 'display', mood: 'aggressive', vocal: 'pant-hoot', rank: 1 }); interaction('display', c, null); roles.display.push(c.id); movers.push({ c, cx: x, cz: z, r: 1.4, speed: 1.1, ang: rnd(i + 50) * 6, vertical: false }); break; }
      case 'play': {
        const a = chimp({ age: 6, sex: 'male', x, z, action: 'play', vocal: 'laugh', mood: 'playful' }), b = chimp({ age: 5, sex: 'female', x: x + 0.6, z, action: 'play', target: a.id, mood: 'playful' });
        a.targetId = b.id; interaction('play', a, b); roles.play.push(a.id, b.id);
        break;
      }
      case 'forage': roles.forage.push(chimp({ age: adult(i + 60), sex: i % 2 ? 'male' : 'female', x, z, action: 'forage', heading: rnd(i + 60) * 6 }).id); break;
      case 'call': roles.call.push(chimp({ age: adult(i + 80), sex: 'male', x, z, action: 'call', vocal: 'pant-hoot' }).id); break;
      default: roles.rest.push(chimp({ age: i % 5 === 0 ? 7 + rnd(i) * 5 : adult(i), sex: i % 2 ? 'male' : 'female', x, z, action: 'rest', heading: rnd(i) * 6 }).id);
    }
  });
  if (world.chimps.length !== 49) throw new Error(`the stage holds ${world.chimps.length} animals, not 49`);
  troops[0].alphaId = roles.walk[0];
  for (const c of world.chimps) for (let k = 0; k < 3; k++) { const o = world.chimps[Math.floor(rnd(c.id * 13 + k) * world.chimps.length)]; if (o !== c) c.bonds[o.id] = 0.4 + rnd(c.id + k) * 0.6; }
  for (let i = 0; i < 12; i++) tree((i % 2 ? 1 : -1) * (26 + rnd(i * 1.3) * 20), -45 * rnd(i * 2.9), 10 + rnd(i) * 10);

  const treeById = new Map(world.trees.map(t => [t.id, t]));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.05, 400);
  camera.position.set(0, 2.6, 0); camera.lookAt(0, 0.4, -10); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const layer = createCreatures({
    scene, world, container: stubContainer(width, height), groundHeight, groundedGait: opts.groundedGait, assets: opts.assets,
    treeAnchor(id, out) { const t = treeById.get(id); if (!t) return false; out.set(t.position[0], groundHeight(t.position[0], t.position[2]) + t.height * 0.95, t.position[2]); return true; },
    trunkAt(id, y, out) { const t = treeById.get(id); if (!t) return false; const r = 0.28 + t.height * 0.017, g = groundHeight(t.position[0], t.position[2]); out.set(t.position[0], y, t.position[2], r * (1 - 0.3 * Math.min(1, Math.max(0, (y - g) / t.height)))); return true; },
    barkColor(_id, out) { out.setRGB(0.1, 0.07, 0.04); return true; },
  }) as StageLayer;
  const frame: CreatureFrame = {
    dt: 0, elapsed: 0, selectedId: roles.walk[0], simRate: rate, playbackRate: rate, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0,
    viewW: width, viewH: height, layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
  };
  // Elapsed seconds and the fraction of a tick, in a typed array: a number in a closure variable is a new heap number
  // on every write, which would show up as the stage's own allocation in tests/render-alloc.test.ts.
  const clock = new Float64Array(2);
  function simTick(dtEco: number) {
    world.time += dtEco / 3600;
    for (let i = 0; i < movers.length; i++) {
      const m = movers[i], c = m.c;
      if (m.vertical) { m.ang += dtEco * 0.02; c.position[1] = 2.5 + Math.abs(Math.sin(m.ang * 0.4)) * 5; continue; }
      m.ang += m.speed / Math.max(0.5, m.r) * dtEco / 60;
      const nx = m.cx + Math.sin(m.ang) * m.r, nz = m.cz + Math.cos(m.ang) * m.r;
      c.heading = Math.atan2(nx - c.position[0], nz - c.position[2]);
      c.position[0] = nx; c.position[2] = nz;
    }
  }
  const mats = (scene.getObjectByName('chimps-lod2') as THREE.InstancedMesh).material as THREE.Material & { userData: Record<string, unknown> };
  let rowData: Float32Array | null = null;
  return {
    world, scene, camera, layer, frame, roles, ids: world.chimps.map(c => c.id),
    step(dt) {
      clock[0] += dt; clock[1] += dt * rate;
      while (clock[1] >= 15) { simTick(15); clock[1] -= 15; }
      frame.dt = dt; frame.elapsed = clock[0]; frame.subTick = clock[1] / 15;
      layer.update(frame);
    },
    anim(id) { const a = layer.debug.anim?.(id); if (!a) throw new Error(`animal ${id} is not on the stage`); return a; },
    rows() {
      if (rowData) return rowData;
      // The body material compiles lazily; its bone texture is reachable through the shader uniforms once patched, and
      // through the x-ray material's closure otherwise. The layer exposes neither, so read it from a compiled program.
      const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader };
      mats.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, null as unknown as THREE.WebGLRenderer);
      rowData = ((shader.uniforms.uBones.value as THREE.DataTexture).image.data as Float32Array);
      return rowData;
    },
    hashRows(hash) {
      const data = this.rows();
      for (const id of this.ids) {
        const o = this.anim(id).slot * ROW_TEXELS * 4;
        hash.update(new Uint8Array(data.buffer, data.byteOffset + o * 4, V1_BONE_FLOATS * 4));
        hash.update(new Uint8Array(data.buffer, data.byteOffset + (o + PARAM_TEXEL * 4) * 4, V1_PARAM_FLOATS * 4));
      }
    },
    async ready() {
      // The hero level's mesh is named after its surface: the procedural one, or the sculpted asset when a test serves it.
      const hero = () => scene.getObjectByName('chimps-lod3') ?? scene.getObjectByName('chimps-lod3-asset');
      for (let i = 0; i < 400 && !(scene.getObjectByName('chimps-lod0') && scene.getObjectByName('chimps-lod1') && hero()); i++) await new Promise(r => setTimeout(r, 25));
      if (!hero()) throw new Error('the finer body levels did not arrive');
    },
    dispose() { layer.dispose(); },
  };
}

export interface StageGolden { hash: string; lods: number[]; clips: string[]; scratching: number }
/**
 * The stage's reference run: 300 frames as scripted, 240 with every animal that may scratch made to (the solve that
 * moves one arm onto the body), 60 more as scripted. Every frame's rows go into one SHA-256.
 */
export async function stageGolden(): Promise<StageGolden> {
  const stage = createStage(), hash = createHash('sha256'), clips = new Set<string>(), lods = [0, 0, 0, 0];
  await stage.ready();
  let scratching = 0;
  const run = (frames: number) => {
    for (let f = 0; f < frames; f++) {
      stage.step(1 / 60); stage.hashRows(hash);
      if (f % 15 === 0) for (const id of stage.ids) { const a = stage.anim(id); clips.add(a.clip); if (a.scratchK > 0.01) scratching++; }
    }
  };
  run(300);
  stage.layer.debug.idleForce = { kind: IDLE.scratch };
  run(240);
  stage.layer.debug.idleForce = undefined;
  run(60);
  for (const id of stage.ids) lods[stage.anim(id).lod]++;
  stage.dispose();
  return { hash: hash.digest('hex'), lods, clips: [...clips].sort(), scratching };
}
