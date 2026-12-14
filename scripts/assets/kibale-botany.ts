import { invariant } from './canonical.ts';
import { add, clamp, cross, dot, lerp, mix, mul, sub, unit, type MeshRange, type Vec3, type Vertex } from './pack-glb.ts';

export type MeshRecipe = [id: string, group: string, variants: number, tri0: number, tri1: number,
  tri2: number, material: string, pivot: string, sizeRule: string];

export const tau = 2 * Math.PI;
const up: Vec3 = [0, 1, 0];

export function seeded(id: string, variant: number, part: string): () => number {
  let state = 2166136261;
  for (const byte of Buffer.from(`kibale/v1/48/${id}/${variant}/${part}`)) state = Math.imul(state ^ byte, 16777619) >>> 0;
  state ||= 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

export function basis(direction: Vec3): [Vec3, Vec3] {
  const a = unit(cross(Math.abs(direction[1]) > 0.9 ? [0, 0, 1] : up, direction));
  return [a, unit(cross(direction, a))];
}

export class Shape {
  readonly vertices: Vertex[] = [];
  readonly indices: number[] = [];
  supportTriangles = 0;

  vertex(p: Vec3, uv: [number, number], slot: number, arc = 0, flutter = 0, transfer = 0, ao = 1): number {
    const crown = transfer ? unit([p[0] / 0.16, (p[1] - 0.37) / 0.38, p[2] / 0.16]) : up;
    this.vertices.push({
      p, uv, slot, arc, flutter, transfer, crown: dot(crown, crown) ? crown : up, ao,
      n: [0, 0, 0], tangent: [0, 0, 0], sign: 1,
    });
    return this.vertices.length - 1;
  }

  tri(a: number, b: number, c: number): void { this.indices.push(a, b, c); }
  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  finish(name: string, slot: number, scale: Vec3, wind: number): MeshRange {
    const bitangents: Vec3[] = this.vertices.map(() => [0, 0, 0]);
    for (let i = 0; i < this.indices.length; i += 3) {
      const [ai, bi, ci] = this.indices.slice(i, i + 3);
      const [a, b, c] = [ai, bi, ci].map(index => this.vertices[index]);
      const ab = sub(b.p, a.p);
      const ac = sub(c.p, a.p);
      const normal = cross(ab, ac);
      invariant(dot(normal, normal) > 1e-20, `Degenerate triangle in ${name}`);
      const u = b.uv[0] - a.uv[0], v = b.uv[1] - a.uv[1];
      const s = c.uv[0] - a.uv[0], t = c.uv[1] - a.uv[1];
      const det = u * t - v * s;
      const tangent = Math.abs(det) > 1e-9 ? unit(mul(sub(mul(ab, t), mul(ac, v)), 1 / det)) : unit(ab);
      const bitangent = Math.abs(det) > 1e-9 ? unit(mul(sub(mul(ac, u), mul(ab, s)), 1 / det)) : unit(cross(normal, tangent));
      for (const index of [ai, bi, ci]) {
        const vertex = this.vertices[index];
        vertex.n = add(vertex.n, normal);
        vertex.tangent = add(vertex.tangent, tangent);
        bitangents[index] = add(bitangents[index], bitangent);
      }
    }
    this.vertices.forEach((vertex, index) => {
      const n = unit(vertex.n);
      const tangent = sub(vertex.tangent, mul(n, dot(vertex.tangent, n)));
      invariant(dot(n, n) > 0.9, `Undefined normal in ${name}`);
      vertex.n = n;
      vertex.tangent = dot(tangent, tangent) > 1e-12 ? unit(tangent) : basis(n)[0];
      vertex.sign = dot(cross(n, vertex.tangent), bitangents[index]) < 0 ? -1 : 1;
    });
    bakeVisibility(this.vertices, this.indices, scale);
    return { name, slot, vertices: this.vertices, indices: this.indices, supportTriangles: this.supportTriangles, wind, scale };
  }
}

interface OccluderTriangle {
  indexes: number[];
  p: Vec3;
  u: Vec3;
  v: Vec3;
  min: Vec3;
  max: Vec3;
}
interface VisibilityTree {
  min: Vec3;
  max: Vec3;
  children?: [VisibilityTree, VisibilityTree];
  triangles?: OccluderTriangle[];
}

function treeFor(triangles: OccluderTriangle[]): VisibilityTree {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const triangle of triangles) for (let axis = 0; axis < 3; axis++) {
    min[axis] = Math.min(min[axis], triangle.min[axis]);
    max[axis] = Math.max(max[axis], triangle.max[axis]);
  }
  if (triangles.length <= 8) return { min, max, triangles };
  const extent = sub(max, min);
  const axis = extent.indexOf(Math.max(...extent));
  const ordered = triangles.slice().sort((a, b) => (a.min[axis] + a.max[axis]) - (b.min[axis] + b.max[axis]));
  const middle = Math.floor(ordered.length / 2);
  return { min, max, children: [treeFor(ordered.slice(0, middle)), treeFor(ordered.slice(middle))] };
}

function blocked(tree: VisibilityTree, point: Vec3, ray: Vec3, inverse: Vec3, vertex: number): boolean {
  let near = 0, far = 0.20;
  for (let axis = 0; axis < 3; axis++) {
    if (Math.abs(ray[axis]) < 1e-12) {
      if (point[axis] < tree.min[axis] || point[axis] > tree.max[axis]) return false;
      continue;
    }
    const a = (tree.min[axis] - point[axis]) * inverse[axis];
    const b = (tree.max[axis] - point[axis]) * inverse[axis];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (far < near) return false;
  }
  if (tree.children) return tree.children.some(child => blocked(child, point, ray, inverse, vertex));
  for (const triangle of tree.triangles!) {
    const h = cross(ray, triangle.v);
    const det = dot(triangle.u, h);
    if (Math.abs(det) < 1e-12 || triangle.indexes.includes(vertex)) continue;
    const delta = sub(point, triangle.p);
    const u = dot(delta, h) / det;
    if (u < 0 || u > 1) continue;
    const q = cross(delta, triangle.u);
    const v = dot(ray, q) / det;
    if (v < 0 || u + v > 1) continue;
    const distance = dot(triangle.v, q) / det;
    if (distance > 0 && distance <= 0.20) return true;
  }
  return false;
}

function bakeVisibility(vertices: Vertex[], indices: number[], scale: Vec3): void {
  const world = vertices.map(({ p }) => [p[0] * scale[0], p[1] * scale[1], p[2] * scale[2]] as Vec3);
  const triangles: OccluderTriangle[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const indexes = indices.slice(i, i + 3);
    const [p, q, r] = indexes.map(index => world[index]);
    triangles.push({ indexes, p, u: sub(q, p), v: sub(r, p),
      min: [Math.min(p[0], q[0], r[0]), Math.min(p[1], q[1], r[1]), Math.min(p[2], q[2], r[2])],
      max: [Math.max(p[0], q[0], r[0]), Math.max(p[1], q[1], r[1]), Math.max(p[2], q[2], r[2])],
    });
  }
  const tree = treeFor(triangles);
  for (const [index, vertex] of vertices.entries()) {
    const n = unit([vertex.n[0] / scale[0], vertex.n[1] / scale[1], vertex.n[2] / scale[2]]);
    const [x, y] = basis(n);
    const origin = add(world[index], mul(n, 0.001));
    let open = 0;
    for (let i = 0; i < 32; i++) {
      const u = (i + 0.5) / 32;
      const phi = i * 2.399963229728653;
      const ray = add(mul(n, Math.sqrt(1 - u)),
        add(mul(x, Math.sqrt(u) * Math.cos(phi)), mul(y, Math.sqrt(u) * Math.sin(phi))));
      if (!blocked(tree, origin, ray, [1 / ray[0], 1 / ray[1], 1 / ray[2]], index)) open++;
    }
    vertex.ao = Math.max(0.35, open / 32);
  }
}

interface TubeOptions {
  path: (s: number) => Vec3;
  radius: (s: number) => number;
  sides: number;
  steps: number;
  slot: number;
  bends?: boolean;
  squash?: number;
}

export function tube(shape: Shape, options: TubeOptions): void {
  const { path, radius, sides, steps, slot, bends = false, squash = 1 } = options;
  const rings: number[][] = [];
  const centers = Array.from({ length: steps + 1 }, (_, i) => path(i / steps));
  const lengths = [0];
  for (let i = 1; i <= steps; i++) lengths.push(lengths[i - 1] + Math.hypot(...sub(centers[i], centers[i - 1])));
  let radial: Vec3 | undefined;
  for (let i = 0; i <= steps; i++) {
    const s = i / steps;
    const tangent = unit(sub(centers[Math.min(i + 1, steps)], centers[Math.max(i - 1, 0)]));
    radial = radial ? unit(sub(radial, mul(tangent, dot(radial, tangent)))) : basis(tangent)[0];
    if (dot(radial, radial) < 0.9) radial = basis(tangent)[0];
    const side = unit(cross(tangent, radial));
    const arc = bends ? lengths[i] / lengths[steps] : 0;
    const ring: number[] = [];
    for (let j = 0; j < sides; j++) {
      const angle = j / sides * tau;
      const p = add(centers[i], mul(add(mul(radial, Math.cos(angle)), mul(side, Math.sin(angle) * squash)), radius(s)));
      ring.push(shape.vertex(p, [j / sides, s], slot, arc));
    }
    rings.push(ring);
  }
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < sides; j++) {
      const k = (j + 1) % sides;
      shape.quad(rings[i][j], rings[i][k], rings[i + 1][k], rings[i + 1][j]);
    }
  }
  for (const end of [0, steps]) {
    const apex = shape.vertex(centers[end], [0.5, end / steps], slot, bends ? end / steps : 0);
    for (let j = 0; j < sides; j++) {
      const a = rings[end][j], b = rings[end][(j + 1) % sides];
      if (end === 0) shape.tri(apex, b, a);
      else shape.tri(apex, a, b);
    }
  }
}

interface BladeOptions {
  root: Vec3;
  along: Vec3;
  crosswise: Vec3;
  length: number;
  width: number;
  fold: number;
  bow: number;
  twist: number;
  joints: number;
  slot: number;
  arc: number;
  transfer?: number;
}

export function blade(shape: Shape, options: BladeOptions): void {
  const { root, along, crosswise, length, width, fold, bow, twist, joints, slot, arc, transfer = 0 } = options;
  const axis = unit(along);
  const side = unit(sub(crosswise, mul(axis, dot(crosswise, axis))));
  const dorsal = unit(cross(side, axis));
  const ridge = (t: number) => add(add(root, mul(axis, length * t)), mul(dorsal, -bow * length * t * t));
  const start = shape.vertex(root, [0.5, 1], slot, arc, 0, transfer);
  let prev: number[] | undefined;
  for (let i = 1; i <= joints; i++) {
    const t = i / (joints + 1);
    const extent = width * 0.5 * Math.pow(Math.sin(Math.PI * t), 0.83);
    const mid = ridge(t);
    const ring = [-1, 0, 1].map(j => {
      const p = add(add(mid, mul(side, j * extent)),
        mul(dorsal, -Math.abs(j) * extent * fold + j * extent * twist * t));
      return shape.vertex(p, [(j + 1) * 0.5, 1 - t], slot, mix(arc, 1, t), Math.abs(j) * t, transfer);
    });
    if (prev) {
      shape.quad(prev[0], prev[1], ring[1], ring[0]);
      shape.quad(prev[1], prev[2], ring[2], ring[1]);
    } else {
      shape.tri(start, ring[1], ring[0]);
      shape.tri(start, ring[2], ring[1]);
    }
    prev = ring;
  }
  const tip = shape.vertex(ridge(1), [0.5, 0], slot, 1, 1, transfer);
  invariant(prev, 'Blade requires an interior joint');
  shape.tri(prev[0], prev[1], tip);
  shape.tri(prev[1], prev[2], tip);
}

const rank = (count: number, kept: number) => Array.from({ length: kept }, (_, i) =>
  kept === 1 ? Math.floor(count / 2) : Math.round(i * (count - 1) / (kept - 1)));

function bough(shape: Shape, id: string, variant: number, lod: number, slot: number): void {
  const rng = seeded(id, variant, 'spine');
  const lean = mix(-0.18, 0.18, rng());
  const path = (s: number): Vec3 => [lean * s * s, s, -0.07 * Math.sin(Math.PI * s)];
  const count = (slot === 0 ? 16 : slot === 1 ? 18 : 14) + 2 * variant;
  if (lod < 2) tube(shape, { path, sides: lod === 0 ? 6 : 3, steps: lod === 0 ? 4 : 1,
    slot: 9, radius: s => mix(0.012, 0.003, s), bends: true });
  if (lod === 2) {
    const a = shape.vertex([0, 0, 0], [0, 1], 9);
    const b = shape.vertex([0.009, 0.12, 0.004], [1, 0.9], 9);
    const c = shape.vertex([-0.008, 0.1, 0.005], [0, 0.9], 9);
    const d = shape.vertex(path(0.87), [0.5, 0.13], 9, 0.87);
    shape.tri(a, b, c);
    shape.tri(a, d, b);
    shape.tri(a, c, d);
    shape.tri(b, d, c);
  }
  for (const i of rank(count, [count, 7, 4][lod])) {
    const random = seeded(id, variant, `blade/${i}`);
    const t = 0.14 + 0.86 * (i + 1) / count;
    const angle = i * (137.5 / 180 * Math.PI) + mix(-0.157, 0.157, random());
    const length = mix(slot === 0 ? 0.14 : 0.10, slot === 0 ? 0.32 : 0.24, random()) * mix(1, 0.75, t);
    blade(shape, { root: path(t), along: [Math.cos(angle), mix(0.12, 0.48, t), Math.sin(angle)],
      crosswise: [-Math.sin(angle), 0.1, Math.cos(angle)], length, width: length * mix(slot === 1 ? 0.28 : 0.45, 0.66, random()),
      fold: mix(0.18, 0.43, random()), bow: mix(0.06, 0.16, random()), twist: mix(-0.34, 0.34, random()),
      joints: lod === 0 ? 2 : 1, slot, arc: t, transfer: [0.55, 0.70, 0.82][lod] });
  }
}

function frond(shape: Shape, id: string, variant: number, lod: number, slot: number, origin: Vec3, angle: number, index: number): void {
  const palm = slot === 6;
  const random = seeded(id, variant, `spine/${index}`);
  const r: Vec3 = [Math.cos(angle), 0, Math.sin(angle)];
  const side: Vec3 = [-r[2], 0, r[0]];
  const length = palm ? mix(0.8, 1.55, random()) : mix(0.6, 1.4, random());
  const path = (s: number): Vec3 => add(origin, add(mul(r, length * (palm ? s : s ** 1.5 * 0.76)),
    [0, length * (palm ? 0.50 : 0.78) * Math.sin(s * (palm ? 2.6 : 2.0)), 0]));
  const count = palm ? 10 + 2 * variant : 14 + 2 * variant;
  tube(shape, { path, sides: lod === 0 && !palm ? 4 : 3, steps: lod === 0 ? (palm ? 5 : 16) : lod === 1 ? 2 : 1,
    radius: s => mix(palm ? 0.018 : 0.007, 0.002, s), slot: 9, bends: true });
  const retained = lod === 0 ? count : lod === 1 ? 4 : 2;
  for (const i of rank(count, retained)) {
    const t = mix(0.19, 0.96, (i + 1) / count);
    for (const sign of [-1, 1]) {
      const extent = (palm ? 0.28 : 0.16) * Math.sin(Math.PI * t) ** 0.65 + 0.02;
      blade(shape, { root: path(t), along: add(mul(side, sign), add(mul(r, 0.42), [0, -0.15, 0])),
        crosswise: r, length: extent, width: extent * (palm ? 0.22 : 0.48), fold: 0.28, bow: 0.15,
        twist: sign * 0.18, joints: 1, slot, arc: t });
    }
  }
}

export function botany(shape: Shape, id: string, variant: number, lod: number, slot: number): [Vec3, number] {
  if (id.endsWith('-bough')) {
    bough(shape, id, variant, lod, slot);
    return [[1, 1, 1], 0.23];
  }
  if (id === 'fern') {
    frond(shape, id, variant, lod, slot, [0, 0, 0], 0, 0);
    return [[1, 1, 1], 0.15];
  }
  if (id === 'palm') {
    const trunk = (s: number): Vec3 => [variant * 0.32 * s * s, s * (1.4 + variant * 0.26), 0];
    tube(shape, { path: trunk, sides: [8, 6, 3][lod], steps: [8, 3, 1][lod],
      radius: s => mix(0.076, 0.045, s) * (1 + 0.065 * Math.cos(s * 60)), slot: 9 });
    const count = 6 + variant * 2;
    for (const i of rank(count, [count, 5, 3][lod])) {
      const angle = i / count * tau;
      if (lod === 2) {
        blade(shape, { root: trunk(1), along: [Math.cos(angle), 0.25, Math.sin(angle)],
          crosswise: [-Math.sin(angle), 0, Math.cos(angle)], length: 1.12, width: 0.42,
          fold: 0.36, bow: 0.35, twist: 0.22, joints: 2, slot, arc: 0 });
      } else frond(shape, id, variant, lod, slot, trunk(1), angle, i);
    }
    return [[1, 1, 1], 0.32];
  }
  const count = (id === 'marantaceae' ? 4 : 5) + variant;
  const epiphyte = id === 'epiphyte';
  for (const i of rank(count, [count, 3, 3][lod])) {
    const random = seeded(id, variant, `blade/${i}`);
    const angle = i * 2.39996 + 0.5 * random();
    const outward: Vec3 = [Math.cos(angle), 0, Math.sin(angle)];
    const tip = add(mul(outward, epiphyte ? 0.055 : 0.12 + i * 0.025), [0, epiphyte ? 0.12 : 0.21 + i * 0.09, 0]);
    const length = epiphyte ? mix(0.18, 0.35, random()) : mix(0.33, 0.60, random());
    if (lod === 0 || (lod === 1 && i === 0)) tube(shape, { path: s => lerp([0, 0, 0], tip, s), radius: s => mix(0.005, 0.002, s),
      sides: 3, steps: 1, slot: 9, bends: true });
    blade(shape, { root: lod === 2 ? [0, 0, 0] : tip, along: add(outward, [0, 0.8 + 0.4 * random(), 0]),
      crosswise: [-outward[2], 0, outward[0]], length: lod === 2 ? length + tip[1] * 0.5 : length,
      width: length * (id === 'aframomum' ? 0.3 : 0.5), fold: 0.4, bow: 0.13, twist: mix(-0.28, 0.28, random()),
      joints: lod === 0 ? 2 : 1, slot, arc: lod === 2 ? 0 : clamp(tip[1], 0.15, 0.55) });
  }
  return [[1, 1, 1], epiphyte ? 0.09 : 0.23];
}
