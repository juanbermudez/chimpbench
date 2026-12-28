// Two animals and the real creature layer on flat ground: what a pair looks like once the layout, the clips, the IK
// and the skinning have all run. Everything a test reads here is drawn output (posed joints and skinned vertices), so
// the same test runs unchanged on an older build and shows what it drew.
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { Action, CallKind, Chimp, LifeStage, Mood, Sex, World } from '../../src/types';
import { createCreatures, type Anim, type CreatureFrame, type CreatureLayer } from '../../src/render/creatures';
import { buildPortraitGeometry } from '../../src/render/creatures/body';
import { adultHeroGeometry } from '../../src/render/creatures/body-hero';
import { B, ROW_TEXELS, boneWorld } from '../../src/render/creatures/rig';
import { installDom, stubContainer } from './dom-stub';
import { bodyLevel, skinPositions } from './rig-fixture';

export interface Who { id: number; age: number; sex: Sex; action: Action; target?: number; mood?: Mood; vocal?: CallKind; meat?: number; swelling?: number; x?: number; z?: number; /** Height above the ground (m). */ y?: number; mother?: number }
/** A straight round trunk: where it stands, its height and its bark's radius (m). */
export interface Trunk { id: number; x: number; z: number; height: number; radius: number }
type Layer = CreatureLayer & { gpu: { rows: THREE.DataTexture }; debug: { anim(id: number): Anim | undefined; groomee?: number; blink: boolean; idle: boolean } };

const stageOf = (age: number): LifeStage => age < 5 ? 'infant' : age < 9 ? 'juvenile' : age < 15 ? 'adolescent' : age < 35 ? 'adult' : 'elder';
let adult: Promise<THREE.BufferGeometry> | undefined, closeBody: THREE.BufferGeometry | undefined;
/** The sculpted adult male's body, as the hero level draws it. */
export function adultBody(): Promise<THREE.BufferGeometry> {
  return adult ??= (async () => {
    const bytes = readFileSync(new URL('../../public/models/chimp/male-lod3.6db6770a1d6838ea.glb', import.meta.url));
    const { scene } = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(new Uint8Array(bytes).buffer, '');
    return adultHeroGeometry(scene, bytes.length).body;
  })();
}

/** `grounded`: the ground path of the WebGPU scene (scene-webgpu.ts); without it, the default WebGL scene's. */
export async function pairStage(who: Who[], opts: { grounded?: boolean; groomee?: number; idle?: boolean; /** Every animal skinned on the procedural body, as the close coat draws it. */ procedural?: boolean; /** Every animal skinned on the body the forest draws up close, with its fingers and toes. */ close?: boolean; /** Trees to climb: a bare trunk each, with its crown's branches left out. */ trunks?: Trunk[] } = {}) {
  installDom();
  const other = opts.close ? closeBody ??= buildPortraitGeometry(0) : bodyLevel('lod1'), male = opts.close ? other : await adultBody();
  const chimps = who.map((o, i) => ({
    id: o.id, name: `C${o.id}`, troopId: 0, natalTroopId: 0, sex: o.sex, age: o.age, stage: stageOf(o.age), position: [o.x ?? i * 0.7, o.y ?? 0, o.z ?? 0], heading: 0,
    action: o.action, targetId: o.target ?? -1, actionTime: 600, hunger: 0.3, thirst: 0.3, energy: 0.8, social: 0.5, stress: 0.2, health: 1, rank: 0.5, elo: 1000, rankOrder: 0,
    motherId: o.mother ?? -1, fatherId: -1, birthTime: 0, deathTime: null, causeOfDeath: null, skills: { climbing: 0.5, foraging: 0.5, hunting: 0.5, social: 0.5 }, bonds: {},
    personality: { boldness: 0.5, sociability: 0.5, aggression: 0.5, playfulness: 0.5 }, appearance: { fur: 0.5, face: 0.5, build: 0.5, brow: 0.5, ears: 0.5 },
    memory: [], episodes: [], candidates: [], reason: '', decisionSource: 'rules', decisionVersion: 0, nextDecision: 0, controller: 'rules', awaitingDecisionSince: null,
    alive: true, pregnancy: 0, cooldown: 0, injury: 0, swelling: o.swelling ?? 0, cycleDay: -1, lactating: false, carryingMeat: o.meat ?? 0, nest: null, mood: o.mood ?? 'calm',
    vocal: o.vocal ?? null, vocalUntil: o.vocal ? 1e9 : 0, partyId: 0, lastConflict: null, allies: [],
  })) as unknown as Chimp[];
  const world = {
    seed: 1, time: 10, day: 1, hour: 10, tick: 0, size: 160, chimps, trees: (opts.trunks ?? []).map(t => ({ id: t.id, species: 'Ficus', common: 'fig', position: [t.x, 0, t.z], height: t.height, canopy: 5, fruit: 0, maxFruit: 1 })), water: [], events: [], parties: [], interactions: [], calls: [], prey: [], stimuli: [],
    troops: [{ id: 0, name: 'N', color: '#f0a64a', emblem: 'C', center: [0, 0, 0], radius: 60, alphaId: -1, alphaSince: 0, maleHierarchy: [], femaleHierarchy: [], alphaHistory: [], adultMales: 0 }],
    environment: { weather: 'clear', rain: 0, cloud: 0, wind: 0.2, humidity: 0.7, temperature: 22, lightningAt: -1, season: 'wet', dayOfYear: 100, daylight: 1, sunAltitude: 0.8, sunAzimuth: 2, moonPhase: 0.5, fruitIndex: 0.5 },
    rng: 1, nextId: 1000, births: 0, deaths: 0, stats: {}, ageRate: 1, modelPolicy: { mode: 'off', asyncGraceMinutes: 5 },
  } as unknown as World;
  const camera = new THREE.PerspectiveCamera(32, 1.4, 0.05, 400);
  camera.position.set(3, 2.2, 5); camera.lookAt(0.4, 0.5, 0); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
  const scene = new THREE.Scene();
  const layer = createCreatures({ scene, world, container: stubContainer(1400, 1000), groundHeight: () => 0, groundedGait: opts.grounded || undefined, treeAnchor: (id, out) => { const t = opts.trunks?.find(o => o.id === id); if (t) out.set(t.x, t.height * 0.95, t.z); return !!t; },
    ...opts.trunks && { trunkAt: (id: number, y: number, out: THREE.Vector4) => { const t = opts.trunks!.find(o => o.id === id); if (t) out.set(t.x, y, t.z, t.radius); return !!t; } } }) as unknown as Layer;
  if (opts.groomee !== undefined) layer.debug.groomee = opts.groomee;
  if (opts.idle === false) layer.debug.idle = false;
  const frame: CreatureFrame = { dt: 0, elapsed: 0, selectedId: null, simRate: 1, playbackRate: 1, camera, daylight: 1, rain: 0, highlightTroopId: null, subTick: 0, viewW: 1400, viewH: 1000,
    layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high' };
  let ticks = 0;
  const P = new Float32Array(3), Q = new Float32Array(4);
  const anim = (id: number) => { const a = layer.debug.anim(id); if (!a) throw new Error(`no animal ${id}`); return a; };
  return {
    world, scene, anim, dispose: () => layer.dispose(),
    chimp: (id: number) => chimps.find(c => c.id === id)!,
    /** Plays `seconds` at 60 frames a second (one simulated second a second, a tick every 15); `each` after every frame. */
    run(seconds: number, each?: (f: number) => void) {
      for (let f = 0, n = Math.round(seconds * 60); f < n; f++) {
        frame.dt = 1 / 60; frame.elapsed += 1 / 60;
        while (Math.floor(frame.elapsed / 15) > ticks) { ticks++; world.time += 15 / 3600; }
        frame.subTick = frame.elapsed / 15 - ticks;
        layer.update(frame); each?.(f);
      }
    },
    /** A posed joint in world space, in body lengths of an adult (divided by the animal's size). */
    joint(id: number, bone: number) { const a = anim(id); boneWorld(a.fk, a.bodyQ, a.bx, a.by, a.bz, a.lift, bone, P, Q); return new THREE.Vector3().fromArray(P).divideScalar(a.morph.size); },
    /** The animal's drawn vertices in world space, skinned from the row its shader reads. */
    skin(id: number) {
      const a = anim(id), g = !opts.procedural && a.chimp.sex === 'male' && a.chimp.age >= 15 ? male : other, p = new Float32Array(g.getAttribute('position').count * 3), o = a.slot * ROW_TEXELS * 4;
      skinPositions(g, (layer.gpu.rows.image.data as unknown as Float32Array).subarray(o, o + ROW_TEXELS * 4), p);
      return new Skin(g, p, a.morph.size);
    },
  };
}
export type PairStage = Awaited<ReturnType<typeof pairStage>>;

const strongest = new WeakMap<THREE.BufferGeometry, Uint8Array>();
/** The bone that moves each vertex most. */
export function boneOf(g: THREE.BufferGeometry): Uint8Array {
  let d = strongest.get(g);
  if (!d) {
    const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight');
    d = new Uint8Array(si.count);
    for (let i = 0; i < si.count; i++) { let k = 0; for (let n = 1; n < 4; n++) if (sw.getComponent(i, n) > sw.getComponent(i, k)) k = n; d[i] = si.getComponent(i, k); }
    strongest.set(g, d);
  }
  return d;
}
export const TRUNK = [B.hips, B.spine, B.chest], HAND = [[B.handL, B.fingL, B.fingL2], [B.handR, B.fingR, B.fingR2]];
export const ARM = [[B.uarmL, B.farmL, ...HAND[0]], [B.uarmR, B.farmR, ...HAND[1]]];

export class Skin {
  private cells: Map<number, number[]> | undefined;
  constructor(readonly g: THREE.BufferGeometry, readonly p: Float32Array, readonly size: number) {}
  vertices(bones: readonly number[]): number[] { const d = boneOf(this.g), out: number[] = []; for (let i = 0; i < d.length; i++) if (bones.includes(d[i])) out.push(i); return out; }
  /** Lowest and highest vertex carried by `bones`, in body lengths above the ground. */
  span(bones: readonly number[]): [number, number] { let lo = Infinity, hi = -Infinity; for (const i of this.vertices(bones)) { const y = this.p[i * 3 + 1] / this.size; lo = Math.min(lo, y); hi = Math.max(hi, y); } return [lo, hi]; }
  /** Whether a world point is inside this surface (the winding number of the mesh round it): the nearest triangle's own
   * normal misreads points off a thin edge, such as an ear or a finger. */
  inside(x: number, y: number, z: number): boolean {
    const p = this.p, ix = this.g.index!.array; let turn = 0;
    for (let t = 0; t < ix.length; t += 3) {
      const i = ix[t] * 3, j = ix[t + 1] * 3, k = ix[t + 2] * 3;
      const ax = p[i] - x, ay = p[i + 1] - y, az = p[i + 2] - z, bx = p[j] - x, by = p[j + 1] - y, bz = p[j + 2] - z, cx = p[k] - x, cy = p[k + 1] - y, cz = p[k + 2] - z;
      const a = Math.hypot(ax, ay, az), b = Math.hypot(bx, by, bz), c = Math.hypot(cx, cy, cz);
      const det = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
      turn += Math.atan2(det, a * b * c + (ax * bx + ay * by + az * bz) * c + (bx * cx + by * cy + bz * cz) * a + (cx * ax + cy * ay + cz * az) * b);
    }
    return turn / (2 * Math.PI) > 0.5;
  }
  /** Distance from a world point to this surface, negative inside; Infinity beyond about 0.25 m. */
  distance(x: number, y: number, z: number): number {
    const S = 0.09, key = (i: number, j: number, k: number) => (i + 512) * 1048576 + (j + 512) * 1024 + k + 512, p = this.p, ix = this.g.index!.array;
    if (!this.cells) {
      this.cells = new Map();
      for (let t = 0; t < ix.length; t += 3) {
        const lo = [0, 0, 0], hi = [0, 0, 0];
        for (let c = 0; c < 3; c++) { const v = [0, 1, 2].map(k => p[ix[t + k] * 3 + c]); lo[c] = Math.floor(Math.min(...v) / S); hi[c] = Math.floor(Math.max(...v) / S); }
        for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) { const h = key(i, j, k), l = this.cells.get(h); if (l) l.push(t); else this.cells.set(h, [t]); }
      }
    }
    const a = Math.floor(x / S), b = Math.floor(y / S), c = Math.floor(z / S), at = new THREE.Vector3(x, y, z), tri = new THREE.Triangle(), near = new THREE.Vector3(), n = new THREE.Vector3();
    let best = Infinity, back = false;
    for (let r = 0; r < 3 && best > (r - 1) * S; r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) for (let k = -r; k <= r; k++) {
      if (Math.max(Math.abs(i), Math.abs(j), Math.abs(k)) !== r) continue;
      for (const t of this.cells.get(key(a + i, b + j, c + k)) ?? []) {
        tri.a.fromArray(p, ix[t] * 3); tri.b.fromArray(p, ix[t + 1] * 3); tri.c.fromArray(p, ix[t + 2] * 3);
        const d = tri.closestPointToPoint(at, near).distanceTo(at);
        if (d < best) { best = d; back = tri.getNormal(n).dot(near.sub(at)) > 0; }
      }
    }
    return back && this.inside(x, y, z) ? -best : best;
  }
}
/** How far part of one animal is from the other's skin in body lengths: the nearest vertex, or how deep the deepest one is (negative). */
export function gap(a: Skin, bones: readonly number[], b: Skin, stride = 3): number {
  let near = Infinity, deep = 0;
  a.vertices(bones).forEach((v, i) => { if (i % stride) return; const d = b.distance(a.p[v * 3], a.p[v * 3 + 1], a.p[v * 3 + 2]) / a.size; if (d < 0) deep = Math.min(deep, d); else near = Math.min(near, d); });
  return deep < 0 ? deep : near;
}
// Inside: signed crossings of the vertical ray above the point, over a grid of columns. Depth: the nearest triangle, over a grid of cells.
const G = 0.05, put = (m: Map<number, number[]>, k: number, t: number) => { const l = m.get(k); if (l) l.push(t); else m.set(k, [t]); };
/**
 * A skin made ready for thousands of "how deep is this point" questions, which Skin.distance takes too long over. Inside:
 * signed crossings of the vertical line through the point, over a grid of columns. Depth: the nearest triangle, over a grid of cells.
 */
export class Solid {
  col = new Map<number, number[]>(); cell = new Map<number, number[]>(); lo = [1e9, 1e9, 1e9]; hi = [-1e9, -1e9, -1e9];
  constructor(readonly s: Skin) {
    const p = s.p, ix = s.g.index!.array;
    for (let i = 0; i < p.length; i++) { this.lo[i % 3] = Math.min(this.lo[i % 3], p[i]); this.hi[i % 3] = Math.max(this.hi[i % 3], p[i]); }
    for (let t = 0; t < ix.length; t += 3) {
      const v = [0, 1, 2].map(c => [0, 1, 2].map(k => p[ix[t + k] * 3 + c])), a = v.map(q => Math.floor(Math.min(...q) / G)), b = v.map(q => Math.floor(Math.max(...q) / G));
      for (let i = a[0]; i <= b[0]; i++) for (let k = a[2]; k <= b[2]; k++) { put(this.col, i * 4096 + k, t); for (let j = a[1]; j <= b[1]; j++) put(this.cell, (i * 4096 + k) * 4096 + j, t); }
    }
  }
  /** To the nearest vertex: enough for how near a palm is. */
  near(x: number, y: number, z: number): number { const p = this.s.p; let q = 1; for (let i = 0; i < p.length; i += 3) { const a = p[i] - x, b = p[i + 1] - y, c = p[i + 2] - z, d = a * a + b * b + c * c; if (d < q) q = d; } return Math.sqrt(q); }
  depth(x: number, y: number, z: number): number {
    if (x < this.lo[0] || y < this.lo[1] || z < this.lo[2] || x > this.hi[0] || y > this.hi[1] || z > this.hi[2]) return 0;
    const p = this.s.p, ix = this.s.g.index!.array, ci = Math.floor(x / G), ck = Math.floor(z / G), cj = Math.floor(y / G); let turn = 0, under = 0;
    for (const t of this.col.get(ci * 4096 + ck) ?? []) {
      const i = ix[t] * 3, j = ix[t + 1] * 3, k = ix[t + 2] * 3, ax = p[i] - x, az = p[i + 2] - z, bx = p[j] - x, bz = p[j + 2] - z, cx = p[k] - x, cz = p[k + 2] - z;
      const u = bx * cz - cx * bz, v = cx * az - ax * cz, w = ax * bz - bx * az;
      if (!((u > 0 && v > 0 && w > 0) || (u < 0 && v < 0 && w < 0))) continue;
      const sum = u + v + w; if ((u * p[i + 1] + v * p[j + 1] + w * p[k + 1]) / sum > y) turn += sum < 0 ? 1 : -1; else under -= sum < 0 ? 1 : -1;
    }
    if (Math.min(turn, under) < 1) return 0;   // (Both ways: the patches of the close-up body have open rims.)
    const at = new THREE.Vector3(x, y, z), tri = new THREE.Triangle(), n = new THREE.Vector3(); let best = 1;
    for (let r = 0; r < 6 && best > (r - 1) * G; r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) for (let k = -r; k <= r; k++) {
      if (Math.max(Math.abs(i), Math.abs(j), Math.abs(k)) !== r) continue;
      for (const t of this.cell.get(((ci + i) * 4096 + ck + k) * 4096 + cj + j) ?? []) { tri.a.fromArray(p, ix[t] * 3); tri.b.fromArray(p, ix[t + 1] * 3); tri.c.fromArray(p, ix[t + 2] * 3); best = Math.min(best, tri.closestPointToPoint(at, n).distanceTo(at)); }
    }
    return best < 1 ? best : 0;
  }
}
