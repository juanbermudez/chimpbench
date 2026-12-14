import * as MikkTSpace from 'three/addons/libs/mikktspace.module.js';
import { clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import type { UV, Vertex } from './chimp-rig.ts';

export type Rect = [number, number, number, number];
export const faceRect: Rect = [0, 0, .5, .5];
const headRect: Rect = [.5, 0, .5, .25];
const digitRect: Rect = [.5, .25, .5, .25];
const trunkRect: Rect = [0, .5, .5, .5];
const limbRect: Rect = [.5, .5, .5, .375];
const swellRect: Rect = [.5, .875, .25, .125];
const padRect: Rect = [.75, .875, .25, .125];

export const atlas = (rect: Rect, u: number, v: number, gutter = 8 / 1024): UV =>
  [rect[0] + gutter + clamp(u) * (rect[2] - 2 * gutter), rect[1] + gutter + clamp(v) * (rect[3] - 2 * gutter)];

export const faceUv = ([x, y, z]: Vec3) => atlas(faceRect,
  .5 + (x + .012 * (z - .1)) / .168, (1.238 - y + .01 * (z - .1)) / .193);

export function bodyChart(p: Vec3, n: Vec3): number {
  const [x, y, z] = p, ax = Math.abs(x), side = x < 0 ? 1 : 0;
  if (y > 1.047) return 0 + (z < .018 ? 1 : 0);
  if (y < .105 || (ax > .25 && y < .44)) {
    const foot = y < .105;
    return (foot ? (n[1] < -.3 ? 6 : 4) : (n[2] < -.3 ? 10 : 8)) + side;
  }
  if (z < -.096 && y < .606 && y > .497 && ax < .063) return 12;
  if ((ax > .18 && y < 1.01) || y < .552) {
    const arm = ax > .18 && y > .20;
    return (arm ? 16 : 20) + side * 2 + (z < -.02 ? 1 : 0);
  }
  return z < -.025 ? 25 : 24;
}

const tile = (rect: Rect, col: number, row: number, cols: number, rows: number): Rect =>
  [rect[0] + rect[2] * col / cols, rect[1] + rect[3] * row / rows, rect[2] / cols, rect[3] / rows];

export function bodyProjection(chart: number, [x, y, z]: Vec3): [Rect, UV] {
  if (chart <= 1) return [tile(headRect, chart, 0, 2, 1), [.5 + (x + .015 * z) / .215, (1.255 - y + .02 * z) / .23]];
  if (chart === 12) return [swellRect, [.5 + x / .126, (.62 - y) / .13]];
  if (chart < 12) {
    const foot = chart < 8;
    const rect = chart === 6 || chart === 7 || chart >= 10 ? padRect : digitRect;
    return [tile(rect, chart % 2, foot ? 0 : 1, 2, 2), [
      foot ? (Math.abs(x) - .04 + .016 * y) / .115 : (Math.abs(x) - .24 + .012 * z) / .18,
      foot ? (.174 - z + .02 * y) / .26 : (.46 - y + .017 * z) / .22,
    ]];
  }
  if (chart < 24) {
    const arm = chart < 20;
    return [tile(limbRect, chart % 4, arm ? 0 : 1, 4, 2), [
      arm ? (Math.abs(x) - .16 + .018 * z) / .26 : (Math.abs(x) - .012 + .018 * z) / .18,
      arm ? (1.05 - y + .018 * z) / .65 : (.57 - y + .018 * z) / .49,
    ]];
  }
  return [tile(trunkRect, chart % 2, 0, 2, 1), [.5 + (x + .015 * z) / .43, (1.07 - y + .014 * z) / .59]];
}

export async function tangents(vertices: Vertex[], indices: number[]) {
  await MikkTSpace.ready;
  const p = new Float32Array(indices.length * 3), n = new Float32Array(p.length), uv = new Float32Array(indices.length * 2);
  for (const [i, index] of indices.entries()) {
    const v = vertices[index];
    p.set(v.p, i * 3);
    n.set(v.n, i * 3);
    uv.set(v.uv, i * 2);
  }
  const generated = MikkTSpace.generateTangents(p, n, uv);
  const split = new Map<string, number>();
  const out: Vertex[] = [];
  const remapped = indices.map((source, i) => {
    const v = vertices[source], o = 4 * i;
    const direction: Vec3 = [generated[o], generated[o + 1], generated[o + 2]];
    const projected = sub(direction, mul(v.n, dot(direction, v.n)));
    const t = Math.hypot(...projected) > 1e-7 ? unit(projected) :
      unit(cross(Math.abs(v.n[1]) < .9 ? [0, 1, 0] : [1, 0, 0], v.n));
    // Match three's glTF/normal-map handedness conversion for +Y-up normal maps.
    const handedness = generated[o + 3] < 0 ? 1 : -1;
    const key = [source, ...t.map(x => Math.round(127 * x)), handedness].join('/');
    const existing = split.get(key);
    if (existing !== undefined) return existing;
    const index = out.length;
    out.push({ ...v, tangent: [...t, handedness] });
    split.set(key, index);
    return index;
  });
  return { vertices: out, indices: remapped };
}
