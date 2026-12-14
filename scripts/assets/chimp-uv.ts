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

export function projectiveRegion(chart: number): number;
export function projectiveRegion(chart: number, rectangle: true): Rect;
export function projectiveRegion(chart: number, rectangle?: true): number | Rect {
  if (rectangle) return [headRect,digitRect,trunkRect,limbRect,swellRect,padRect][chart] ?? faceRect;
  if (chart < 4) return 0;
  if (chart === 12) return 4;
  if (chart < 12) return 1;
  return chart < 24 ? 3 : 2;
}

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

export interface FlatChart {
  coordinates: UV[];
  width: number;
  height: number;
}

/**
 * Least-squares conformal map. Each oriented triangle supplies two
 * Cauchy-Riemann residuals. Area weighting gives the Dirichlet integral;
 * two pinned vertices remove the translation, rotation and scale null modes.
 */
export function flattenChart(vertices: Vertex[], indices: number[]): FlatChart {
  const n = vertices.length, degrees = 2 * n;
  if (!n) return { coordinates: [], width: 0, height: 0 };
  const rows = new Int32Array(indices.length * 2);
  const coefficients = new Float64Array(indices.length * 2);
  const diag = new Float64Array(degrees);
  let a = 0, b = 0;
  const farthest = (from: number) => {
    let found = from, distance = -1;
    for (let i = 0; i < n; i++) {
      const delta = sub(vertices[i].p, vertices[from].p);
      const distance2 = dot(delta, delta);
      if (distance2 > distance) { found = i; distance = distance2; }
    }
    return found;
  };
  a = farthest(0);
  b = farthest(a);
  const origin = vertices[a].uv;
  const end = vertices[b].uv;
  const scale = Math.max(.005, Math.hypot(...sub(vertices[b].p, vertices[a].p)));
  let along: UV = [end[0] - origin[0], origin[1] - end[1]];
  const length = Math.hypot(...along);
  along = length > 1e-8 ? [along[0] / length, along[1] / length] : [1, 0];
  const x = new Float64Array(degrees);
  for (const [i, v] of vertices.entries()) {
    const u = (v.uv[0] - origin[0]) * scale / Math.max(.001,length);
    const w = (origin[1] - v.uv[1]) * scale / Math.max(.001,length);
    x[i] = along[0] * u + along[1] * w;
    x[i+n] = along[0] * w - along[1] * u;
  }
  x[a] = 0; x[b] = scale; x[a+n] = 0; x[b+n] = 0;
  for (let f = 0; f < indices.length; f += 3) {
    const i = indices[f], j = indices[f+1], k = indices[f+2];
    const edge = sub(vertices[j].p, vertices[i].p), next = sub(vertices[k].p, vertices[i].p);
    const len = Math.hypot(...edge), twiceArea = Math.hypot(...cross(edge,next));
    if (len < 1e-9 || twiceArea < 1e-12) continue;
    const px = dot(edge,next) / len, py = twiceArea / len, weight = 1 / Math.sqrt(twiceArea);
    const gx = [-py,py,0], gy = [px-len,-px,len];
    for (let v = 0; v < 3; v++) {
      const o = f * 2 + v, node = indices[f+v];
      rows[o] = node;
      rows[o+3] = node+n;
      coefficients[o] = weight * gx[v];
      coefficients[o+3] = weight * gy[v];
      diag[node] += weight * weight * (gx[v]**2 + gy[v]**2);
      diag[node+n] = diag[node];
    }
  }
  const multiply = (from: Float64Array, into: Float64Array) => {
    into.fill(0);
    for (let o = 0; o < rows.length; o += 6) {
      let u = 0, v = 0;
      for (let i = 0; i < 3; i++) {
        const gx = coefficients[o+i], gy = coefficients[o+i+3];
        const x = from[rows[o+i]], y = from[rows[o+i+3]];
        u += gx*x - gy*y;
        v += gy*x + gx*y;
      }
      for (let i = 0; i < 3; i++) {
        const gx = coefficients[o+i], gy = coefficients[o+i+3];
        into[rows[o+i]] += gx*u + gy*v;
        into[rows[o+i+3]] += -gy*u + gx*v;
      }
    }
    for (const pin of [a,b,a+n,b+n]) into[pin] = 0;
  };
  const r = new Float64Array(degrees), direction = new Float64Array(degrees), q = new Float64Array(degrees);
  multiply(x,r);
  let error = 0;
  for (let i = 0; i < degrees; i++) {
    r[i] = -r[i];
    direction[i] = r[i] / (diag[i] || 1);
    error += r[i] * direction[i];
  }
  const target = Math.max(1e-19,1e-14*error);
  for (let iteration = 0; iteration < 1800 && error > target; iteration++) {
    multiply(direction,q);
    let bend = 0;
    for (let i = 0; i < degrees; i++) bend += direction[i]*q[i];
    if (bend <= 1e-25) break;
    const step = error / bend;
    let after = 0;
    for (let i = 0; i < degrees; i++) {
      x[i] += step * direction[i];
      r[i] -= step * q[i];
      after += r[i]*r[i] / (diag[i] || 1);
    }
    const beta = after/error;
    error = after;
    for (let i = 0; i < degrees; i++) direction[i] = r[i] / (diag[i] || 1) + beta*direction[i];
  }
  // Conformal least squares can fold a few triangles at a deep saddle.
  // Project their signed areas back into the oriented half plane before packing.
  const orientedArea = (a:number,b:number,c:number) => (x[b]-x[a])*(x[c+n]-x[a+n])-(x[b+n]-x[a+n])*(x[c]-x[a]);
  let orientation = 0;
  for (let i=0; i<indices.length; i+=3) orientation += Math.sign(orientedArea(indices[i],indices[i+1],indices[i+2]));
  const sign = orientation < 0 ? -1 : 1;
  for (let pass = 0; pass < 96; pass++) {
    let changed = false;
    for (let i=0;i<indices.length;i+=3) {
      const a=indices[i], b=indices[i+1], c=indices[i+2];
      const area = sign*orientedArea(a,b,c);
      const gx = [x[b+n]-x[c+n],x[c+n]-x[a+n],x[a+n]-x[b+n]];
      const gy = [x[c]-x[b],x[a]-x[c],x[b]-x[a]];
      const gradient = gx.reduce((value,k,index)=>value+k*k+gy[index]**2,0);
      const floor = Math.max(2e-10,gradient*.004);
      if (area >= floor || gradient < 1e-18) continue;
      const step = sign * (floor-area) / gradient;
      for (const [k,index] of [a,b,c].entries()) {
        x[index] += step*gx[k];
        x[index+n] += step*gy[k];
      }
      changed = true;
    }
    if (!changed) break;
  }
  const coordinates: UV[] = [];
  let lowX = Infinity, lowY = Infinity, highX = -Infinity, highY = -Infinity;
  for (let i = 0; i < n; i++) {
    const u = along[0]*x[i] - along[1]*x[i+n], v = -along[1]*x[i] - along[0]*x[i+n];
    coordinates.push([u,v]);
    lowX = Math.min(lowX,u); lowY = Math.min(lowY,v);
    highX = Math.max(highX,u); highY = Math.max(highY,v);
  }
  for (const uv of coordinates) { uv[0] -= lowX; uv[1] -= lowY; }
  return { coordinates, width: highX-lowX, height: highY-lowY };
}

/** Remove collinear UV triples introduced by the final unsigned-short rounding. */
export function snapChart(vertices: Vertex[], indices: number[]): Vertex[] {
  const uv = vertices.map(v => v.uv.map(t=>Math.round(t*65535)) as UV);
  const affected = uv.map(()=>[] as number[]);
  for (const [corner,index] of indices.entries()) affected[index].push(corner-corner%3);
  const area = (corner:number) => {
    const a=uv[indices[corner]],b=uv[indices[corner+1]],c=uv[indices[corner+2]];
    return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  };
  const changed = new Set<number>();
  for (let corner=0; corner<indices.length; corner+=3) {
    if (area(corner)) continue;
    const triangle = indices.slice(corner,corner+3);
    const [p,q,r] = triangle.map(i=>vertices[i].uv);
    const sign = Math.sign((q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]));
    let repaired = false;
    for (const i of triangle) {
      const original = uv[i];
      const prior = affected[i].map(face=>Math.sign(area(face)));
      for (const [x,y] of [[-1,0],[1,0],[0,-1],[0,1],[-2,0],[2,0],[0,-2],[0,2]]) {
        uv[i] = [original[0]+x,original[1]+y];
        if (uv[i].every(k=>k>=0&&k<=65535) && area(corner) && (!sign||Math.sign(area(corner))===sign) &&
          affected[i].every((face,s)=>prior[s]===0 || Math.sign(area(face))===prior[s])) {
          changed.add(i);
          repaired = true;
          break;
        }
      }
      if (repaired) break;
      uv[i] = original;
    }
  }
  return vertices.map((v,i)=>changed.has(i)?{...v,uv:[uv[i][0]/65535,uv[i][1]/65535]}:v);
}
